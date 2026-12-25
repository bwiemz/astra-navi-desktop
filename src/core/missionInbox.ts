import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import {
  MAX_HYBRID_RECOVERY_ATTEMPTS,
  type HybridRecoveryProposal,
  type HybridRecoveryStatus,
  type HybridRecoverySummary,
  type MissionInboxActRequest,
  type MissionInboxActResult,
  type MissionInboxDecision,
  type MissionInboxDecisionKind,
  type MissionInboxDraftOutcome,
  type MissionInboxItem,
  type MissionInboxObjective,
  type MissionInboxSnapshot,
  type MissionInboxSource,
  type MissionInboxStatus,
  type MissionInboxStopOutcome,
  type MissionInboxUndoReport,
  type MissionInboxVerifiedOutcome,
  type WhereWereWeReport,
} from "../shared/missionInbox.ts";
import { undoWords } from "../shared/undoWords.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ApprovalAnswerOutcome, ApprovalCard } from "./missionApproval.ts";
import type { DurableMission, MissionCancelOutcome, PinnedMissionView } from "./missionPlan.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import type { SnapshotUndoManager, UndoResult } from "./snapshotUndo.ts";
import { scrubCredentialTokens } from "./supportBundle.ts";
import { listOfWords, readIfBusyBefore, textsIn, type WordsKept } from "./wordsKept.ts";

export {
  MAX_HYBRID_RECOVERY_ATTEMPTS,
  type HybridRecoveryProposal,
  type HybridRecoveryStatus,
  type HybridRecoverySummary,
  type MissionInboxActRequest,
  type MissionInboxActResult,
  type MissionInboxDecision,
  type MissionInboxDecisionKind,
  type MissionInboxDraftOutcome,
  type MissionInboxItem,
  type MissionInboxObjective,
  type MissionInboxSnapshot,
  type MissionInboxSource,
  type MissionInboxStatus,
  type MissionInboxStopOutcome,
  type MissionInboxUndoReport,
  type MissionInboxVerifiedOutcome,
  type WhereWereWeReport,
};

const MAX_ITEMS = 50;
const MAX_OUTCOMES_PER_ITEM = 40;
const MAX_SNAPSHOTS_PER_ITEM = 25;
const MAX_RECOVERY_PROPOSALS = 50;
const MAX_TEXT_CHARS = 400;
const MAX_TITLE_CHARS = 140;
/** A preview of this length may have been cut. The phone apps hold the same number. */
const MAX_PREVIEW_CHARS = 500;
const PROPOSAL_ID_RE = /^[A-Za-z0-9_:-]{6,80}$/;

const PC_ONLY_RECOVERY_RE =
  /(?:^|[^a-z0-9])(?:keys?|recovery|secrets?|signing|keyring|credentials?|passphrase|mission[-_ ]?resume|crash[-_ ]?recovery|keychain|keystore)(?:$|[^a-z0-9])/i;

export class HybridRecoveryLimitError extends Error {
  readonly code = "max-recovery-attempts-exceeded" as const;
  readonly attempt: number;
  readonly maxAttempts: number;

  constructor(attempt: number, maxAttempts: number, detail?: string) {
    super(
      detail
        ? `max-recovery-attempts-exceeded: ${detail}`
        : `max-recovery-attempts-exceeded: recovery attempt ${attempt} exceeds hard limit (${maxAttempts}).`,
    );
    this.name = "HybridRecoveryLimitError";
    this.attempt = attempt;
    this.maxAttempts = maxAttempts;
  }
}

/** Scrubs secrets & credential tokens from recovery proposal prose before persistence or broadcast. */
export function scrubHybridRecoveryText(raw: string, max = MAX_TEXT_CHARS): string {
  const scrubbed = scrubCredentialTokens(withoutSecrets(raw));
  return scrubbed.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Whether a proposal's command may go on past what is shown of it. */
export function mayBeCutShort(preview: string): boolean {
  return preview.length >= MAX_PREVIEW_CHARS;
}

/**
 * Fail-closed PC-only classification for hybrid recovery proposals:
 * any proposal marked `sensitive` / `pcOnly` or touching keys, credentials, recovery,
 * signing, keyring, `mission_resume`, or crash-recovery MUST remain PC-only (`pcOnly: true`).
 */
export function isPcOnlyRecoveryProposal(
  input: Partial<
    Pick<
      HybridRecoveryProposal,
      | "sensitive"
      | "pcOnly"
      | "failedStepTitle"
      | "failureReason"
      | "proposedStepTitle"
      | "proposedToolName"
      | "proposedCommandPreview"
    >
  > | null | undefined,
): boolean {
  if (!input) return false;
  if (input.sensitive === true || input.pcOnly === true) return true;
  const fields = [
    input.failedStepTitle,
    input.failureReason,
    input.proposedStepTitle,
    input.proposedToolName,
    input.proposedCommandPreview,
  ];
  for (const value of fields) {
    if (typeof value === "string" && value.length > 0 && PC_ONLY_RECOVERY_RE.test(value)) {
      return true;
    }
  }
  return false;
}

/** Minimal Bearer-safe owner summary (zero failureReason, tool name, or command preview). */
export function toHybridRecoverySummary(proposal: HybridRecoveryProposal): HybridRecoverySummary {
  return {
    proposalId: proposal.proposalId,
    stepNumber: proposal.stepNumber,
    totalSteps: proposal.totalSteps,
    failedStepTitle: scrubHybridRecoveryText(proposal.failedStepTitle, MAX_TITLE_CHARS),
    proposedStepTitle: scrubHybridRecoveryText(proposal.proposedStepTitle, MAX_TITLE_CHARS),
    recoveryAttempt: proposal.recoveryAttempt,
    maxAttempts: proposal.maxAttempts,
    pcOnly: proposal.pcOnly || proposal.sensitive || isPcOnlyRecoveryProposal(proposal),
  };
}

const StatusSchema = lazySchema(() => z.enum([
  "running",
  "waiting_decision",
  "paused",
  "completed",
  "stopped",
  "undone",
  "failed",
]));

const SourceSchema = lazySchema(() => z.enum(["desktop", "phone", "voice", "cli", "mission"]));

const VerifiedOutcomeSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(80),
  taskId: z.string().min(1).max(120),
  label: z.string().min(1).max(MAX_TITLE_CHARS),
  detail: z.string().max(MAX_TEXT_CHARS),
  verifiedAt: z.string(),
  artifactPath: z.string().max(400).optional(),
}));

const DraftOutcomeSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(80),
  taskId: z.string().min(1).max(120),
  label: z.string().min(1).max(MAX_TITLE_CHARS),
  detail: z.string().max(MAX_TEXT_CHARS),
  createdAt: z.string(),
}));

const DecisionSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(120),
  taskId: z.string().min(1).max(120),
  kind: z.enum(["approval", "clarification", "review"]),
  prompt: z.string().min(1).max(MAX_TEXT_CHARS),
  options: z.array(z.string().min(1).max(80)).max(8),
  approvalId: z.string().max(120).optional(),
  proposalId: z.string().max(120).optional(),
  pcOnly: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
  resolution: z.string().max(200).optional(),
}));

const HybridRecoveryProposalSchema = lazySchema(() => z.object({
  proposalId: z.string().min(1).max(120),
  missionId: z.string().min(1).max(120),
  taskId: z.string().min(1).max(120),
  stepNumber: z.number().int().min(1).max(999),
  totalSteps: z.number().int().min(1).max(999),
  failedStepTitle: z.string().min(1).max(MAX_TITLE_CHARS),
  failureReason: z.string().max(MAX_TEXT_CHARS),
  proposedStepTitle: z.string().min(1).max(MAX_TITLE_CHARS),
  proposedToolName: z.string().max(120),
  proposedCommandPreview: z.string().max(MAX_PREVIEW_CHARS),
  recoveryAttempt: z.union([z.literal(1), z.literal(2)]),
  maxAttempts: z.number().int().min(1).max(MAX_HYBRID_RECOVERY_ATTEMPTS),
  sensitive: z.boolean(),
  pcOnly: z.boolean(),
  approvalId: z.string().max(120).optional(),
  status: z.enum(["pending", "approved", "denied", "expired"]),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
  resolvedVia: z.string().max(120).optional(),
}));

const ItemSchema = lazySchema(() => z.object({
  taskId: z.string().min(1).max(120),
  missionId: z.string().max(120).optional(),
  title: z.string().min(1).max(MAX_TITLE_CHARS),
  summary: z.string().max(MAX_TEXT_CHARS),
  status: StatusSchema,
  progress: z.string().max(120),
  snapshotIds: z.array(z.string().min(1).max(120)).max(MAX_SNAPSHOTS_PER_ITEM),
  verifiedOutcomes: z.array(VerifiedOutcomeSchema).max(MAX_OUTCOMES_PER_ITEM),
  draftOutcomes: z.array(DraftOutcomeSchema).max(MAX_OUTCOMES_PER_ITEM).default([]),
  nextDecision: DecisionSchema.nullable(),
  source: SourceSchema.default("desktop"),
  createdAt: z.string(),
  updatedAt: z.string(),
  stoppedAt: z.string().optional(),
  undoneAt: z.string().optional(),
  lastUndoSummary: z.string().max(MAX_TEXT_CHARS).optional(),
}));

const PersistedSchema = lazySchema(() => z.object({
  version: z.literal(1),
  lastActionableTaskId: z.string().nullable(),
  updatedAt: z.string(),
  items: z.array(ItemSchema),
  recoveryProposals: z.array(HybridRecoveryProposalSchema).default([]),
}));

function cleanText(raw: string, max = MAX_TEXT_CHARS): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, max);
}

function isActiveStatus(status: MissionInboxStatus): boolean {
  return status === "running" || status === "waiting_decision" || status === "paused";
}

function cloneDecision(decision: MissionInboxDecision | null): MissionInboxDecision | null {
  if (!decision) return null;
  return {
    ...decision,
    options: [...decision.options],
  };
}

function cloneRecoveryProposal(proposal: HybridRecoveryProposal): HybridRecoveryProposal {
  return { ...proposal };
}

function cloneItem(item: MissionInboxItem): MissionInboxItem {
  return {
    ...item,
    snapshotIds: [...item.snapshotIds],
    verifiedOutcomes: item.verifiedOutcomes.map((entry) => ({ ...entry })),
    draftOutcomes: item.draftOutcomes.map((entry) => ({ ...entry })),
    nextDecision: cloneDecision(item.nextDecision),
  };
}

function toObjective(item: MissionInboxItem): MissionInboxObjective {
  return {
    taskId: item.taskId,
    ...(item.missionId ? { missionId: item.missionId } : {}),
    title: item.title,
    summary: item.summary,
    status: item.status,
    progress: item.progress,
    updatedAt: item.updatedAt,
  };
}

/** The short, spoken reply for what a stop came to. */
function stopMessage(title: string, outcome: MissionInboxStopOutcome): string {
  switch (outcome) {
    case "stopped":
      return `Stopped "${title}".`;
    case "already_stopped":
      return `"${title}" was already stopped.`;
    case "already_finished":
      return `"${title}" had already finished.`;
    case "nothing_running":
      return `"${title}" wasn't running any more, so I've marked it stopped.`;
    case "unconfirmed":
      return `I couldn't confirm "${title}" stopped.`;
  }
}

export interface MissionInboxActionContext {
  source?: MissionInboxSource;
  deviceName?: string;
}

export interface MissionInboxDeps {
  /** Path to durable JSON store (`<data>/mission-inbox.json`). */
  file: string;
  /** Optional encrypted store sealing the inbox on disk (uses `writeFileDurably` underneath). */
  encryptedStore?: EncryptedStore | null;
  /** Optional `SnapshotUndoManager` (or lazy getter) used when undoing a task's file edits. */
  snapshotUndo?:
    | Pick<SnapshotUndoManager, "undo">
    | (() => Pick<SnapshotUndoManager, "undo"> | null | undefined);
  /** Optional custom undo handler (overrides `snapshotUndo.undo` when provided). */
  undoSnapshot?: (snapshotId: string, task: MissionInboxItem) => Promise<UndoResult>;
  /**
   * Called first on every stop, to cut speech and the brain turn at once, whatever the
   * task's state. It must not cancel a mission: `stopMission` owns that, so one stop reaches
   * the board once. For a task with no mission, its returning is what confirms the stop and
   * its throwing leaves the stop unconfirmed.
   */
  onStopTask?: (
    task: MissionInboxItem,
    ctx: MissionInboxActionContext,
  ) => Promise<void> | void;
  /**
   * The one way a stop cancels the durable mission bound by `missionId`. Its outcome decides
   * whether the task is marked stopped; a throw, or an answer outside `MissionCancelOutcome`,
   * counts as unconfirmed.
   */
  stopMission?: (
    missionId: string,
    ctx: MissionInboxActionContext,
  ) => Promise<MissionCancelOutcome> | MissionCancelOutcome;
  /** Called when rolling back a durable mission without file snapshots. */
  rollbackMission?: (missionId: string) => Promise<boolean> | boolean;
  /**
   * Answers an open `ApprovalDesk` approval card by ID, saying which case it was: settled,
   * absent (no such open card) or refused (not this surface's to answer; still open).
   */
  answerApproval?: (
    approvalId: string,
    allowed: boolean,
    ctx: MissionInboxActionContext,
  ) => Promise<ApprovalAnswerOutcome> | ApprovalAnswerOutcome;
  /** Called after any non-approval decision (clarification/review) is resolved. */
  onDecisionResolved?: (
    decision: MissionInboxDecision,
    resolution: { allowed?: boolean; option?: string },
    ctx: MissionInboxActionContext,
  ) => Promise<void> | void;
  /**
   * Called before committing a Phase 2 hybrid recovery proposal approval/denial.
   * Returning `{ ok: false, reason?, statusCode? }` (or throwing) aborts the inbox mutation
   * cleanly so `MissionInboxStore` and `MissionBoard` never split-brain.
   */
  onRecoveryDecided?: (
    proposal: HybridRecoveryProposal,
    decision: { allow: boolean; via?: string },
    ctx: MissionInboxActionContext,
  ) => unknown;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
}

export interface ProposeHybridRecoveryInput {
  proposalId?: string;
  missionId: string;
  taskId?: string;
  missionTitle?: string;
  stepNumber: number;
  totalSteps: number;
  failedStepTitle: string;
  failureReason: string;
  proposedStepTitle: string;
  proposedToolName: string;
  proposedCommandPreview: string;
  recoveryAttempt?: number;
  maxAttempts?: number;
  sensitive?: boolean;
  pcOnly?: boolean;
  approvalId?: string;
  createdAt?: string;
}

export interface DecideHybridRecoveryInput extends MissionInboxActionContext {
  allow: boolean;
  via?: string;
}

export interface UpsertInboxTaskInput {
  taskId?: string;
  missionId?: string;
  title: string;
  summary?: string;
  status?: MissionInboxStatus;
  progress?: string;
  source?: MissionInboxSource;
  snapshotId?: string;
  snapshotIds?: readonly string[];
  makeActionable?: boolean;
}

export interface RecordVerifiedOutcomeInput {
  taskId?: string;
  id?: string;
  label: string;
  detail: string;
  artifactPath?: string;
  verifiedAt?: string;
}

export interface RecordDraftOutcomeInput {
  taskId?: string;
  id?: string;
  label: string;
  detail: string;
  createdAt?: string;
}

export interface SetNextDecisionInput {
  taskId?: string;
  id?: string;
  kind: MissionInboxDecisionKind;
  prompt: string;
  options?: readonly string[];
  approvalId?: string;
  /** Only the PC may answer it (a sensitive approval card). */
  pcOnly?: boolean;
  sensitive?: boolean;
  createdAt?: string;
  /** `false` leaves the bound task ("stop", "undo that", "where were we?") as it is. */
  makeActionable?: boolean;
}

/**
 * Single canonical Mission Inbox shared across desktop Mission Control, CLI,
 * fast voice commands, and Pocket Astra phone Station.
 *
 * Persisted atomically via `writeFileDurably` (never plain `rename` or fixed `.tmp`).
 */
export class MissionInboxStore {
  private readonly deps: MissionInboxDeps;
  private readonly sealed: SealedDocument | null;
  private readonly listeners = new Set<(snapshot: MissionInboxSnapshot) => void>();
  private items: MissionInboxItem[] = [];
  private recoveryProposals: HybridRecoveryProposal[] = [];
  private lastActionableTaskId: string | null = null;
  private updatedAt: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(deps: MissionInboxDeps) {
    this.deps = deps;
    this.sealed = deps.encryptedStore
      ? new SealedDocument(deps.file, deps.encryptedStore, "mission-inbox.enc")
      : null;
    this.updatedAt = this.nowIso();
  }

  private nowIso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private resolveSnapshotUndo(): Pick<SnapshotUndoManager, "undo"> | null {
    const raw = this.deps.snapshotUndo;
    if (!raw) return null;
    return typeof raw === "function" ? (raw() ?? null) : raw;
  }

  /** Loads persisted Mission Inbox state from disk, ignoring missing or corrupted files safely. */
  async load(): Promise<void> {
    try {
      const raw = this.sealed
        ? await this.sealed.read()
        : await readFile(this.deps.file, "utf8");
      if (raw === null) return;
      let parsed: ReturnType<typeof PersistedSchema.safeParse> | null;
      try {
        parsed = PersistedSchema.safeParse(JSON.parse(raw));
      } catch {
        parsed = null;
      }
      if (!parsed?.success) {
        console.warn("[mission-inbox] saved state is unreadable; starting fresh.");
        // The next save keeps his copy aside instead of writing over it.
        this.sealed?.keepAsideOnNextWrite();
        return;
      }
      this.items = parsed.data.items.slice(0, MAX_ITEMS).map(cloneItem);
      this.recoveryProposals = parsed.data.recoveryProposals
        .slice(0, MAX_RECOVERY_PROPOSALS)
        .map((proposal) => ({
          ...cloneRecoveryProposal(proposal),
          pcOnly: proposal.pcOnly || proposal.sensitive || isPcOnlyRecoveryProposal(proposal),
        }));
      this.lastActionableTaskId = parsed.data.lastActionableTaskId;
      this.updatedAt = parsed.data.updatedAt;
      this.normalizeBinding();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[mission-inbox] could not read saved inbox:", error);
      }
    }
  }

  /** Waits for any pending durable disk write to settle. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  /** Subscribes to live inbox snapshot updates (for Station SSE and desktop UI). */
  subscribe(listener: (snapshot: MissionInboxSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snap);
      } catch (error) {
        console.warn("[mission-inbox] subscriber failed:", error);
      }
    }
  }

  private persist(): Promise<void> {
    const payload = `${JSON.stringify(
      {
        version: 1,
        lastActionableTaskId: this.lastActionableTaskId,
        updatedAt: this.updatedAt,
        items: this.items,
        recoveryProposals: this.recoveryProposals,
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
        await mkdir(dirname(this.deps.file), { recursive: true, mode: 0o700 });
        await writeFileDurably(this.deps.file, payload);
      });
    return this.writeChain;
  }

  readonly words: WordsKept = listOfWords<MissionInboxItem | HybridRecoveryProposal>({
    ready: () => readIfBusyBefore(this.sealed, () => this.load()),
    all: () => [...this.items, ...this.recoveryProposals],
    words: (entry) =>
      "proposalId" in entry
        ? [
            entry.failedStepTitle,
            entry.failureReason,
            entry.proposedStepTitle,
            entry.proposedCommandPreview,
            ...textsIn(entry.facts),
          ]
        : [
            entry.title,
            entry.summary,
            entry.progress,
            entry.lastUndoSummary,
            ...entry.verifiedOutcomes.flatMap((done) => [
              done.label,
              done.detail,
              done.artifactPath,
            ]),
            ...entry.draftOutcomes.flatMap((draft) => [draft.label, draft.detail]),
            ...textsIn(entry.nextDecision),
          ],
    at: (entry) => entry.createdAt,
    remove: (gone) => {
      this.items = this.items.filter((item) => !gone.has(item));
      this.recoveryProposals = this.recoveryProposals.filter((proposal) => !gone.has(proposal));
      this.updatedAt = this.nowIso();
      this.normalizeBinding();
      this.emit();
    },
    save: () => this.persist(),
    document: () => this.sealed,
  });

  private normalizeBinding(): void {
    if (
      this.lastActionableTaskId &&
      !this.items.some((entry) => entry.taskId === this.lastActionableTaskId)
    ) {
      this.lastActionableTaskId = null;
    }
    if (!this.lastActionableTaskId && this.items.length > 0) {
      const active = this.items.find((entry) => isActiveStatus(entry.status));
      this.lastActionableTaskId = active?.taskId ?? this.items[0]?.taskId ?? null;
    }
  }

  private findItem(taskId?: string | null): MissionInboxItem | undefined {
    const trimmed = taskId?.trim();
    if (!trimmed) return undefined;
    return this.items.find((entry) => entry.taskId === trimmed || entry.missionId === trimmed);
  }

  /** Resolves the single bound task ID shared by "Where were we?", "stop that", and "undo that". */
  resolveTargetTaskId(explicitTaskId?: string): string | null {
    const explicit = this.findItem(explicitTaskId);
    if (explicit) return explicit.taskId;
    const bound = this.findItem(this.lastActionableTaskId);
    if (bound) return bound.taskId;
    const active = this.items.find((entry) => isActiveStatus(entry.status));
    if (active) return active.taskId;
    return this.items[0]?.taskId ?? null;
  }

  /** Canonical snapshot shared identically across desktop, CLI, and Pocket Astra phone Station. */
  snapshot(): MissionInboxSnapshot {
    this.normalizeBinding();
    const bound = this.findItem(this.lastActionableTaskId);
    const active =
      (bound && isActiveStatus(bound.status) ? bound : undefined) ??
      this.items.find((entry) => isActiveStatus(entry.status)) ??
      bound ??
      this.items[0] ??
      null;

    // Explicitly verified outcomes only — draftOutcomes are NEVER merged here.
    const verifiedSeen = new Set<string>();
    const verifiedOutcomes: MissionInboxVerifiedOutcome[] = [];
    const orderedForVerified = active
      ? [active, ...this.items.filter((entry) => entry.taskId !== active.taskId)]
      : this.items;
    for (const item of orderedForVerified) {
      for (const outcome of [...item.verifiedOutcomes].reverse()) {
        if (verifiedSeen.has(outcome.id)) continue;
        verifiedSeen.add(outcome.id);
        verifiedOutcomes.push({ ...outcome });
        if (verifiedOutcomes.length >= 30) break;
      }
      if (verifiedOutcomes.length >= 30) break;
    }

    const pendingDecision =
      (active?.nextDecision && !active.nextDecision.resolvedAt ? active.nextDecision : null) ??
      this.items.find((entry) => entry.nextDecision && !entry.nextDecision.resolvedAt)
        ?.nextDecision ??
      null;

    return {
      version: 1,
      activeObjective: active ? toObjective(active) : null,
      verifiedOutcomes,
      nextDecision: cloneDecision(pendingDecision),
      recoveryProposals: this.getPendingRecoveryProposals(),
      items: this.items.map(cloneItem),
      lastActionableTaskId: this.lastActionableTaskId,
      updatedAt: this.updatedAt,
    };
  }

  /** Returns all currently pending Phase 2 hybrid recovery proposals (cloned). */
  getPendingRecoveryProposals(): HybridRecoveryProposal[] {
    return this.recoveryProposals
      .filter((proposal) => proposal.status === "pending")
      .map(cloneRecoveryProposal);
  }

  /** Looks up any hybrid recovery proposal (pending or settled) by proposalId or linked approvalId. */
  findRecoveryProposal(proposalOrApprovalId: string): HybridRecoveryProposal | null {
    const needle = proposalOrApprovalId.trim();
    if (!needle) return null;
    const found = this.recoveryProposals.find(
      (proposal) => proposal.proposalId === needle || proposal.approvalId === needle,
    );
    return found ? cloneRecoveryProposal(found) : null;
  }

  /**
   * Records a Phase 2 hybrid mission recovery proposal for a failed step.
   *
   * Security invariants:
   * - Hard-capped at `<= 2` attempts per failed step (`max-recovery-attempts-exceeded` fail-closed).
   * - Scrubs `failedStepTitle`, `failureReason`, `proposedStepTitle`, `proposedToolName`, and
   *   `proposedCommandPreview` through `withoutSecrets` + `scrubCredentialTokens` before storage/SSE.
   * - Fail-closed `pcOnly: true` whenever `sensitive`, `pcOnly`, or touching keys/credentials/
   *   recovery/signing/keyring/`mission_resume`/crash-recovery.
   */
  async proposeHybridRecovery(input: ProposeHybridRecoveryInput): Promise<HybridRecoveryProposal> {
    const missionId = cleanText(input.missionId, 120);
    if (!missionId) {
      throw new Error("missionId is required for hybrid recovery proposal.");
    }
    const stepNumber = Math.trunc(input.stepNumber);
    if (!Number.isFinite(input.stepNumber) || stepNumber < 1 || stepNumber > 999) {
      throw new Error("stepNumber must be a positive integer.");
    }
    const totalSteps = Math.max(
      stepNumber,
      Math.min(999, Number.isFinite(input.totalSteps) ? Math.trunc(input.totalSteps) : stepNumber),
    );

    if (
      input.maxAttempts !== undefined &&
      (!Number.isFinite(input.maxAttempts) || Math.trunc(input.maxAttempts) < 1)
    ) {
      throw new HybridRecoveryLimitError(
        input.recoveryAttempt ?? 1,
        MAX_HYBRID_RECOVERY_ATTEMPTS,
        "maxAttempts must be between 1 and 2.",
      );
    }
    const maxAttempts =
      input.maxAttempts === undefined
        ? MAX_HYBRID_RECOVERY_ATTEMPTS
        : Math.min(MAX_HYBRID_RECOVERY_ATTEMPTS, Math.trunc(input.maxAttempts));

    const priorForStep = this.recoveryProposals.filter(
      (entry) => entry.missionId === missionId && entry.stepNumber === stepNumber,
    ).length;

    const rawAttempt = input.recoveryAttempt === undefined ? priorForStep + 1 : input.recoveryAttempt;
    if (
      !Number.isInteger(rawAttempt) ||
      rawAttempt < 1 ||
      rawAttempt > MAX_HYBRID_RECOVERY_ATTEMPTS ||
      rawAttempt > maxAttempts ||
      priorForStep >= maxAttempts
    ) {
      throw new HybridRecoveryLimitError(
        Number.isFinite(rawAttempt) ? rawAttempt : priorForStep + 1,
        maxAttempts,
      );
    }
    const recoveryAttempt = rawAttempt as 1 | 2;

    let proposalId: string;
    if (input.proposalId !== undefined && input.proposalId.trim() !== "") {
      const candidate = input.proposalId.trim();
      if (!PROPOSAL_ID_RE.test(candidate)) {
        throw new Error("proposalId must be 6-80 safe characters.");
      }
      if (this.recoveryProposals.some((entry) => entry.proposalId === candidate)) {
        throw new Error(`Duplicate recovery proposalId "${candidate}".`);
      }
      proposalId = candidate;
    } else {
      proposalId = `rec_${randomBytes(10).toString("hex")}`;
    }

    const now = input.createdAt ?? this.nowIso();
    const taskId = cleanText(input.taskId?.trim() || `mission:${missionId}`, 120);
    const failedStepTitle =
      scrubHybridRecoveryText(input.failedStepTitle, MAX_TITLE_CHARS) || `Step ${stepNumber}`;
    const failureReason = scrubHybridRecoveryText(input.failureReason, MAX_TEXT_CHARS);
    const proposedStepTitle =
      scrubHybridRecoveryText(input.proposedStepTitle, MAX_TITLE_CHARS) || "Revised step";
    const proposedToolName = scrubHybridRecoveryText(input.proposedToolName, 120);
    const proposedCommandPreview = scrubHybridRecoveryText(
      input.proposedCommandPreview,
      MAX_PREVIEW_CHARS,
    );
    const sensitive = input.sensitive === true;
    const pcOnly =
      isPcOnlyRecoveryProposal(input) ||
      isPcOnlyRecoveryProposal({
        sensitive,
        pcOnly: input.pcOnly,
        failedStepTitle,
        failureReason,
        proposedStepTitle,
        proposedToolName,
        proposedCommandPreview,
      });
    const approvalId = input.approvalId?.trim() ? input.approvalId.trim().slice(0, 120) : undefined;

    for (const existing of this.recoveryProposals) {
      if (
        existing.missionId === missionId &&
        existing.stepNumber === stepNumber &&
        existing.status === "pending"
      ) {
        existing.status = "expired";
        existing.resolvedAt = now;
      }
    }

    let item = this.findItem(taskId) ?? this.findItem(missionId);
    if (!item) {
      item = {
        taskId,
        missionId,
        title: scrubHybridRecoveryText(input.missionTitle || failedStepTitle, MAX_TITLE_CHARS) || failedStepTitle,
        summary: failureReason,
        status: "waiting_decision",
        progress: `Step ${stepNumber}/${totalSteps}`,
        snapshotIds: [],
        verifiedOutcomes: [],
        draftOutcomes: [],
        nextDecision: null,
        source: "mission",
        createdAt: now,
        updatedAt: now,
      };
      this.items = [item, ...this.items].slice(0, MAX_ITEMS);
    } else {
      item.missionId = item.missionId || missionId;
      item.status = "waiting_decision";
      item.progress = `Step ${stepNumber}/${totalSteps}`;
      if (failureReason) item.summary = failureReason;
      item.updatedAt = now;
      this.items = [item, ...this.items.filter((entry) => entry.taskId !== item?.taskId)];
    }

    const proposal: HybridRecoveryProposal = {
      proposalId,
      missionId,
      taskId: item.taskId,
      stepNumber,
      totalSteps,
      failedStepTitle,
      failureReason,
      proposedStepTitle,
      proposedToolName,
      proposedCommandPreview,
      recoveryAttempt,
      maxAttempts,
      sensitive,
      pcOnly,
      ...(approvalId ? { approvalId } : {}),
      status: "pending",
      createdAt: now,
    };
    this.recoveryProposals = [proposal, ...this.recoveryProposals].slice(0, MAX_RECOVERY_PROPOSALS);

    item.nextDecision = {
      id: proposal.proposalId,
      taskId: item.taskId,
      kind: "approval",
      prompt: cleanText(
        `Step ${stepNumber} failed — Approve revised step? (Attempt ${recoveryAttempt}/${maxAttempts}): ${proposedStepTitle}`,
        MAX_TEXT_CHARS,
      ),
      options: pcOnly ? ["Approve on PC only", "Deny"] : ["Approve revised step", "Deny"],
      ...(approvalId ? { approvalId } : {}),
      proposalId: proposal.proposalId,
      pcOnly,
      sensitive,
      createdAt: now,
    };

    this.lastActionableTaskId = item.taskId;
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return cloneRecoveryProposal(proposal);
  }

  /** Approves or denies a pending hybrid recovery proposal and syncs state across all surfaces. */
  async decideHybridRecovery(
    proposalId: string,
    decision: DecideHybridRecoveryInput,
  ): Promise<MissionInboxActResult> {
    const needle = proposalId.trim();
    const proposal = needle
      ? this.recoveryProposals.find(
          (entry) => entry.proposalId === needle || entry.approvalId === needle,
        )
      : undefined;
    if (!proposal || proposal.status !== "pending") {
      return {
        ok: false,
        action: "decide_recovery",
        taskId: proposal?.taskId ?? null,
        message: "That revised step proposal was already answered or is no longer pending.",
        snapshot: this.snapshot(),
      };
    }

    const ctx: MissionInboxActionContext = {
      source: decision.source ?? "desktop",
      ...(decision.deviceName ? { deviceName: decision.deviceName } : {}),
    };
    const via =
      decision.via?.trim() ||
      (ctx.deviceName ? `${ctx.source ?? "phone"}:${ctx.deviceName}` : (ctx.source ?? "desktop"));

    if (proposal.approvalId && this.deps.answerApproval) {
      const settled = await this.deps.answerApproval(proposal.approvalId, decision.allow, ctx);
      if (!settled) {
        return {
          ok: false,
          action: "decide_recovery",
          taskId: proposal.taskId,
          message: "That approval was already answered or is no longer open.",
          snapshot: this.snapshot(),
        };
      }
    }

    const now = this.nowIso();
    const resolvedVia = cleanText(via, 120);

    // Invoke MissionBoard / downstream authority BEFORE mutating proposal state so any refusal
    // (PC-only, unpinned mission, policy refusal, stale step) prevents split-brain and never
    // returns HTTP 200 OK while MissionBoard stays blocked.
    if (this.deps.onRecoveryDecided) {
      const preview: HybridRecoveryProposal = {
        ...cloneRecoveryProposal(proposal),
        status: decision.allow ? "approved" : "denied",
        resolvedAt: now,
        resolvedVia,
      };
      try {
        const outcome = (await this.deps.onRecoveryDecided(
          preview,
          { allow: decision.allow, via: resolvedVia },
          ctx,
        )) as { ok?: unknown; reason?: unknown; statusCode?: unknown } | null | undefined;
        if (outcome && typeof outcome === "object" && outcome.ok === false) {
          const reason =
            cleanText(typeof outcome.reason === "string" ? outcome.reason : "", MAX_TEXT_CHARS) ||
            "That revised step decision was refused by the mission board.";
          const statusCode =
            typeof outcome.statusCode === "number" && outcome.statusCode >= 400
              ? outcome.statusCode
              : 409;
          return {
            ok: false,
            action: "decide_recovery",
            taskId: proposal.taskId,
            message: reason,
            error: reason,
            statusCode,
            snapshot: this.snapshot(),
          };
        }
      } catch (err) {
        const reason =
          cleanText(err instanceof Error ? err.message : String(err), MAX_TEXT_CHARS) ||
          "That revised step decision could not be applied.";
        return {
          ok: false,
          action: "decide_recovery",
          taskId: proposal.taskId,
          message: reason,
          error: reason,
          statusCode: 409,
          snapshot: this.snapshot(),
        };
      }
    }

    proposal.status = decision.allow ? "approved" : "denied";
    proposal.resolvedAt = now;
    proposal.resolvedVia = resolvedVia;

    const item = this.findItem(proposal.taskId) ?? this.findItem(proposal.missionId);
    const linkedDecision =
      item?.nextDecision &&
      (item.nextDecision.proposalId === proposal.proposalId ||
        item.nextDecision.id === proposal.proposalId ||
        (proposal.approvalId && item.nextDecision.approvalId === proposal.approvalId))
        ? cloneDecision(item.nextDecision)
        : null;

    if (item) {
      if (linkedDecision) {
        item.nextDecision = null;
      }
      item.status = decision.allow ? "running" : "stopped";
      if (!decision.allow) item.stoppedAt = now;
      item.updatedAt = now;
      this.lastActionableTaskId = item.taskId;
    }

    if (linkedDecision && this.deps.onDecisionResolved) {
      await this.deps.onDecisionResolved(
        linkedDecision,
        { allowed: decision.allow, option: decision.allow ? "Approve revised step" : "Deny" },
        ctx,
      );
    }

    this.updatedAt = now;
    this.emit();
    await this.persist();

    const verb = decision.allow ? "Approved" : "Denied";
    return {
      ok: true,
      action: "decide_recovery",
      taskId: proposal.taskId,
      message: `${verb} revised step ${proposal.stepNumber} (Attempt ${proposal.recoveryAttempt}/${proposal.maxAttempts}): ${proposal.proposedStepTitle}.`,
      snapshot: this.snapshot(),
      decisionResolved: {
        decisionId: proposal.proposalId,
        allowed: decision.allow,
        option: decision.allow ? "Approve revised step" : "Deny",
      },
      recoveryResolved: {
        proposalId: proposal.proposalId,
        allowed: decision.allow,
        status: proposal.status,
        via: proposal.resolvedVia,
        proposal: cloneRecoveryProposal(proposal),
      },
    };
  }

  /** Creates or updates a task in the unified Mission Inbox and persists durably. */
  async upsertTask(input: UpsertInboxTaskInput): Promise<MissionInboxItem> {
    const now = this.nowIso();
    const taskId = input.taskId?.trim() || `task-${randomBytes(4).toString("hex")}`;
    const title = cleanText(input.title, MAX_TITLE_CHARS) || "Untitled task";
    const summary = cleanText(input.summary ?? "", MAX_TEXT_CHARS);
    const existing = this.findItem(taskId);
    const incomingSnaps = [
      ...(input.snapshotId ? [input.snapshotId.trim()] : []),
      ...(input.snapshotIds ?? []).map((id) => id.trim()),
    ].filter(Boolean);

    let target: MissionInboxItem;
    if (existing) {
      existing.title = title;
      if (input.summary !== undefined) existing.summary = summary;
      if (input.missionId !== undefined) existing.missionId = input.missionId.trim() || undefined;
      if (input.status !== undefined) existing.status = input.status;
      if (input.progress !== undefined) existing.progress = cleanText(input.progress, 120);
      if (input.source !== undefined) existing.source = input.source;
      for (const snapId of incomingSnaps) {
        if (!existing.snapshotIds.includes(snapId)) {
          existing.snapshotIds.push(snapId);
          if (existing.snapshotIds.length > MAX_SNAPSHOTS_PER_ITEM) {
            existing.snapshotIds.shift();
          }
        }
      }
      existing.updatedAt = now;
      target = existing;
      // Move updated task to the top of the ordered inbox
      this.items = [existing, ...this.items.filter((entry) => entry.taskId !== existing.taskId)];
    } else {
      target = {
        taskId,
        ...(input.missionId?.trim() ? { missionId: input.missionId.trim() } : {}),
        title,
        summary,
        status: input.status ?? "running",
        progress: cleanText(input.progress ?? "In progress", 120),
        snapshotIds: [...new Set(incomingSnaps)].slice(-MAX_SNAPSHOTS_PER_ITEM),
        verifiedOutcomes: [],
        draftOutcomes: [],
        nextDecision: null,
        source: input.source ?? "desktop",
        createdAt: now,
        updatedAt: now,
      };
      this.items = [target, ...this.items].slice(0, MAX_ITEMS);
    }

    if (input.makeActionable !== false && (isActiveStatus(target.status) || !this.lastActionableTaskId)) {
      this.lastActionableTaskId = target.taskId;
    } else if (input.makeActionable === true) {
      this.lastActionableTaskId = target.taskId;
    }
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return cloneItem(target);
  }

  /** Binds a `snapshotUndo` snapshot ID to a task so "undo that" restores that exact edit. */
  async attachSnapshot(taskId: string, snapshotId: string): Promise<MissionInboxItem | null> {
    const cleanSnap = snapshotId.trim();
    if (!cleanSnap) return null;
    const item = this.findItem(taskId);
    if (!item) return null;
    if (!item.snapshotIds.includes(cleanSnap)) {
      item.snapshotIds.push(cleanSnap);
      if (item.snapshotIds.length > MAX_SNAPSHOTS_PER_ITEM) {
        item.snapshotIds.shift();
      }
    }
    const now = this.nowIso();
    item.updatedAt = now;
    this.lastActionableTaskId = item.taskId;
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return cloneItem(item);
  }

  /**
   * Records an explicitly verified outcome on a task.
   * Kept strictly separate from unverified/drafted items (`recordDraftOutcome`).
   */
  async recordVerifiedOutcome(
    input: RecordVerifiedOutcomeInput,
  ): Promise<MissionInboxVerifiedOutcome> {
    const targetId = this.resolveTargetTaskId(input.taskId);
    let item = this.findItem(targetId);
    if (!item) {
      await this.upsertTask({
        taskId: input.taskId,
        title: cleanText(input.label, MAX_TITLE_CHARS) || "Verified task",
        status: "running",
      });
      item = this.items[0];
    }
    if (!item) throw new Error("Mission inbox could not resolve a target task.");
    const now = input.verifiedAt ?? this.nowIso();
    const outcome: MissionInboxVerifiedOutcome = {
      id: input.id?.trim() || `ver-${randomBytes(4).toString("hex")}`,
      taskId: item.taskId,
      label: cleanText(input.label, MAX_TITLE_CHARS) || "Verified outcome",
      detail: cleanText(input.detail, MAX_TEXT_CHARS),
      verifiedAt: now,
      ...(input.artifactPath?.trim()
        ? { artifactPath: input.artifactPath.trim().slice(0, 400) }
        : {}),
    };
    const existingIdx = item.verifiedOutcomes.findIndex((entry) => entry.id === outcome.id);
    if (existingIdx >= 0) item.verifiedOutcomes[existingIdx] = outcome;
    else item.verifiedOutcomes.push(outcome);
    if (item.verifiedOutcomes.length > MAX_OUTCOMES_PER_ITEM) {
      item.verifiedOutcomes = item.verifiedOutcomes.slice(-MAX_OUTCOMES_PER_ITEM);
    }
    item.updatedAt = now;
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return { ...outcome };
  }

  /**
   * Records a drafted / unverified item separately so it is NEVER presented as verified.
   */
  async recordDraftOutcome(input: RecordDraftOutcomeInput): Promise<MissionInboxDraftOutcome> {
    const targetId = this.resolveTargetTaskId(input.taskId);
    let item = this.findItem(targetId);
    if (!item) {
      await this.upsertTask({
        taskId: input.taskId,
        title: cleanText(input.label, MAX_TITLE_CHARS) || "Draft task",
        status: "running",
      });
      item = this.items[0];
    }
    if (!item) throw new Error("Mission inbox could not resolve a target task.");
    const now = input.createdAt ?? this.nowIso();
    const draft: MissionInboxDraftOutcome = {
      id: input.id?.trim() || `draft-${randomBytes(4).toString("hex")}`,
      taskId: item.taskId,
      label: cleanText(input.label, MAX_TITLE_CHARS) || "Draft item",
      detail: cleanText(input.detail, MAX_TEXT_CHARS),
      createdAt: now,
    };
    const existingIdx = item.draftOutcomes.findIndex((entry) => entry.id === draft.id);
    if (existingIdx >= 0) item.draftOutcomes[existingIdx] = draft;
    else item.draftOutcomes.push(draft);
    if (item.draftOutcomes.length > MAX_OUTCOMES_PER_ITEM) {
      item.draftOutcomes = item.draftOutcomes.slice(-MAX_OUTCOMES_PER_ITEM);
    }
    item.updatedAt = now;
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return { ...draft };
  }

  /** Sets the pending decision needed for a task and updates the bound actionable task. */
  async setNextDecision(input: SetNextDecisionInput): Promise<MissionInboxDecision> {
    const targetId = this.resolveTargetTaskId(input.taskId);
    let item = this.findItem(targetId);
    if (!item) {
      await this.upsertTask({
        taskId: input.taskId,
        title: cleanText(input.prompt, MAX_TITLE_CHARS) || "Pending decision",
        status: "waiting_decision",
        ...(input.makeActionable === false ? { makeActionable: false } : {}),
      });
      item = this.items[0];
    }
    if (!item) throw new Error("Mission inbox could not resolve a target task.");
    const now = input.createdAt ?? this.nowIso();
    const options =
      input.options && input.options.length > 0
        ? input.options.map((opt) => cleanText(opt, 80)).filter(Boolean).slice(0, 8)
        : input.kind === "approval"
          ? ["Approve", "Deny"]
          : ["Continue", "Cancel"];
    const decision: MissionInboxDecision = {
      id: input.id?.trim() || `dec-${randomBytes(4).toString("hex")}`,
      taskId: item.taskId,
      kind: input.kind,
      prompt: cleanText(input.prompt, MAX_TEXT_CHARS) || "Decision needed.",
      options,
      ...(input.approvalId?.trim() ? { approvalId: input.approvalId.trim() } : {}),
      ...(input.pcOnly === true ? { pcOnly: true } : {}),
      ...(input.sensitive === true ? { sensitive: true } : {}),
      createdAt: now,
    };
    item.nextDecision = decision;
    if (item.status === "running" || item.status === "paused") {
      item.status = "waiting_decision";
    }
    item.updatedAt = now;
    if (input.makeActionable !== false) this.lastActionableTaskId = item.taskId;
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return cloneDecision(decision) as MissionInboxDecision;
  }

  /** Clears a pending decision by decision ID or approval ID without failing if already cleared. */
  async clearDecision(decisionOrApprovalId: string, resolution?: string): Promise<boolean> {
    const needle = decisionOrApprovalId.trim();
    if (!needle) return false;
    const item = this.items.find(
      (entry) =>
        entry.nextDecision?.id === needle || entry.nextDecision?.approvalId === needle,
    );
    if (!item || !item.nextDecision) return false;
    const now = this.nowIso();
    item.nextDecision = null;
    if (item.status === "waiting_decision") {
      item.status = resolution === "denied" ? "stopped" : "running";
    }
    item.updatedAt = now;
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return true;
  }

  /**
   * Zero-LLM structured "Where were we?" summary used identically by
   * instant voice commands, desktop Mission Control, CLI, and Pocket Astra.
   */
  whereWereWe(taskId?: string): WhereWereWeReport {
    const snap = this.snapshot();
    const targetId = this.resolveTargetTaskId(taskId);
    const item = this.findItem(targetId);
    if (!item) {
      return {
        taskId: null,
        objective: null,
        verified: [],
        nextDecision: null,
        spokenSummary: "Nothing is currently active in the Mission Inbox.",
      };
    }

    const objective = toObjective(item);
    const verified = item.verifiedOutcomes.map((entry) => ({ ...entry }));
    const nextDecision =
      item.nextDecision && !item.nextDecision.resolvedAt
        ? cloneDecision(item.nextDecision)
        : snap.nextDecision;

    const parts: string[] = [];
    const statusLabel = item.status.replace(/_/g, " ");
    const progressBit = item.progress ? `, ${item.progress}` : "";
    parts.push(`Current objective: ${item.title} (${statusLabel}${progressBit}).`);
    if (verified.length > 0) {
      const labels = verified.slice(-3).map((v) => v.label).join("; ");
      parts.push(`Verified: ${labels}.`);
    } else if (item.draftOutcomes.length > 0) {
      parts.push(
        `Nothing verified yet (${item.draftOutcomes.length} unverified draft item${item.draftOutcomes.length === 1 ? "" : "s"}).`,
      );
    } else {
      parts.push("No verified outcomes yet.");
    }
    if (nextDecision) {
      parts.push(`Next decision needed: ${nextDecision.prompt}`);
    } else {
      parts.push("No decision is waiting on you.");
    }

    return {
      taskId: item.taskId,
      objective,
      verified,
      nextDecision,
      spokenSummary: parts.join(" "),
    };
  }

  /**
   * Stops the exact bound task (`lastActionableTaskId` or explicit `taskId`) and says only
   * what is confirmed. `onStopTask` cuts speech and the brain turn first, whatever follows.
   * A task bound to a mission is marked stopped only when the board confirms the cancel
   * (`cancelled` or `already_cancelled`) or holds no such mission (`missing`: see
   * `settleWithoutMission`); one that had finished is said to have finished. A task with no
   * outside work is marked stopped once `onStopTask` returns. Anything else keeps the
   * task's real status on every surface and answers `ok: false`.
   * Keeps `lastActionableTaskId` pointed at this task so an immediate "undo that" rolls it back.
   */
  async stopActiveTask(
    options: { taskId?: string } & MissionInboxActionContext = {},
  ): Promise<MissionInboxActResult> {
    const targetId = this.resolveTargetTaskId(options.taskId);
    const item = this.findItem(targetId);
    if (!item) {
      return {
        ok: false,
        action: "stop",
        taskId: null,
        message: "No active task in the Mission Inbox to stop.",
        snapshot: this.snapshot(),
      };
    }

    const ctx: MissionInboxActionContext = {
      source: options.source ?? "desktop",
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    };

    let localHaltFailed = false;
    try {
      await this.deps.onStopTask?.(cloneItem(item), ctx);
    } catch (error) {
      localHaltFailed = true;
      console.warn("[mission-inbox] onStopTask hook failed:", error);
    }

    // Read the status after the hook: a stop that landed meanwhile is not cancelled twice.
    let outcome: MissionInboxStopOutcome;
    if (item.status === "stopped") outcome = "already_stopped";
    else if (item.status === "completed") outcome = "already_finished";
    else if (item.missionId) outcome = await this.cancelBoundMission(item, item.missionId, ctx);
    else outcome = localHaltFailed ? "unconfirmed" : "stopped";

    const now = this.nowIso();
    let changed = this.lastActionableTaskId !== item.taskId;
    // Preserve binding to this exact task so "undo that" right after "stop that" acts on it!
    this.lastActionableTaskId = item.taskId;
    if (
      outcome === "stopped" ||
      outcome === "nothing_running" ||
      (outcome === "already_stopped" && item.status !== "stopped")
    ) {
      item.status = "stopped";
      item.stoppedAt = now;
      item.updatedAt = now;
      changed = true;
    } else if (outcome === "already_finished" && item.status !== "completed") {
      item.status = "completed";
      item.updatedAt = now;
      changed = true;
    }
    if (changed) {
      this.updatedAt = now;
      this.emit();
      await this.persist();
    }

    return {
      ok: outcome !== "unconfirmed",
      action: "stop",
      taskId: item.taskId,
      message: stopMessage(item.title, outcome),
      stopOutcome: outcome,
      snapshot: this.snapshot(),
    };
  }

  /** Asks the board, through `stopMission` alone, to cancel a task's mission. */
  private async cancelBoundMission(
    item: MissionInboxItem,
    missionId: string,
    ctx: MissionInboxActionContext,
  ): Promise<MissionInboxStopOutcome> {
    const stopMission = this.deps.stopMission;
    // Nothing here can cancel the mission, so nothing can confirm that it stopped.
    if (!stopMission) return "unconfirmed";
    let outcome: unknown;
    try {
      outcome = await stopMission(missionId, ctx);
    } catch (error) {
      console.warn("[mission-inbox] stopMission hook failed:", error);
      return "unconfirmed";
    }
    if (outcome === "cancelled") return "stopped";
    if (outcome === "already_cancelled") return "already_stopped";
    if (outcome === "already_finished") return "already_finished";
    if (outcome === "missing") return this.settleWithoutMission(item, missionId, ctx);
    // `failed`, or an answer outside the contract (an old boolean): unconfirmed.
    return "unconfirmed";
  }

  /**
   * The board holds no mission by this id: a finished one it has since let go, or an id
   * that was never a board mission. There is nothing there to cancel, so the task is not
   * left unstoppable. A pending approval is first declined through the approval path, so
   * no open approval is left behind a stopped task; only `settled` (declined now) and
   * `absent` (no longer open) let the stop settle. `refused`, a throw, no approval path, or
   * an answer that says nothing keeps the stop unconfirmed and changes nothing. Once it will
   * settle, recovery proposals for the mission, which can no longer apply, are expired.
   */
  private async settleWithoutMission(
    item: MissionInboxItem,
    missionId: string,
    ctx: MissionInboxActionContext,
  ): Promise<MissionInboxStopOutcome> {
    const decision = item.nextDecision;
    let declined = false;
    // A recovery decision (`proposalId`) is settled by expiring its proposal, below.
    if (decision?.approvalId && !decision.proposalId && !decision.resolvedAt) {
      // An approval may still be waiting and nothing here can answer it.
      if (!this.deps.answerApproval) return "unconfirmed";
      let answer: unknown;
      try {
        answer = await this.deps.answerApproval(decision.approvalId, false, ctx);
      } catch (error) {
        console.warn("[mission-inbox] answerApproval hook failed:", error);
        return "unconfirmed";
      }
      if (answer !== "settled" && answer !== "absent") return "unconfirmed";
      declined = answer === "settled";
      if (item.nextDecision?.id === decision.id) item.nextDecision = null;
    }
    await this.expireRecoveryProposalsForMission(missionId, "mission:missing");
    // Declined now: the step it held is stopped. Otherwise nothing was left running.
    return declined ? "stopped" : "nothing_running";
  }

  /**
   * Undoes the exact bound task (`lastActionableTaskId` or explicit `taskId`)
   * using `snapshotUndo` rollback for every snapshot bound to that task, restoring files cleanly
   * and syncing the updated inbox to desktop and phone SSE.
   */
  async undoActiveTask(
    options: { taskId?: string } & MissionInboxActionContext = {},
  ): Promise<MissionInboxActResult> {
    const targetId = this.resolveTargetTaskId(options.taskId);
    const item = this.findItem(targetId);
    if (!item) {
      return {
        ok: false,
        action: "undo",
        taskId: null,
        message: "No actionable task in the Mission Inbox to undo.",
        snapshot: this.snapshot(),
      };
    }

    if ((item.status === "undone" || item.lastUndoSummary) && item.snapshotIds.length === 0) {
      return {
        ok: false,
        action: "undo",
        taskId: item.taskId,
        message:
          item.status === "undone"
            ? `"${item.title}" was already undone.`
            : `"${item.title}" can't be undone any further than it was.`,
        snapshot: this.snapshot(),
      };
    }

    const undoManager = this.resolveSnapshotUndo();
    const undoFn =
      this.deps.undoSnapshot ??
      (undoManager
        ? (snapshotId: string): Promise<UndoResult> =>
            undoManager.undo(snapshotId, { by: "user", asked: false })
        : null);

    if (item.snapshotIds.length > 0 && undoFn) {
      const toUndo = [...item.snapshotIds].reverse();
      const results: Omit<UndoResult, "backend" | "snapshotId">[] = [];
      const undoneIds: string[] = [];
      let failureError: string | undefined;
      let stays = false;

      for (const snapshotId of toUndo) {
        try {
          const result = await undoFn(snapshotId, cloneItem(item));
          results.push(result);
          // One of which more may come back keeps its place here, to be tried again. What came
          // before it is undone all the same: an undo leaves alone what is not as that change
          // left it.
          if (result.ok || result.finished || result.stopped === "already") {
            undoneIds.push(snapshotId);
            stays ||= !result.ok && (result.partial === true || result.skippedPaths.length > 0);
          } else if (!result.unchanged) {
            failureError ??= result.error ?? `Undo failed for snapshot ${snapshotId}.`;
          }
        } catch (error) {
          failureError ??= error instanceof Error ? error.message : String(error);
          results.push({ ok: false, restoredPaths: [], removedPaths: [], skippedPaths: [] });
        }
      }

      const undoReport: MissionInboxUndoReport = {
        snapshotIds: undoneIds,
        restoredPaths: results.flatMap((result) => result.restoredPaths),
        removedPaths: results.flatMap((result) => result.removedPaths),
        skippedPaths: results.flatMap((result) => result.skippedPaths),
        ...(failureError ? { error: failureError } : {}),
      };

      const summary = `"${item.title}": ${undoWords(results)}`;
      const changedFiles = undoReport.restoredPaths.length + undoReport.removedPaths.length > 0;
      if (undoneIds.length === 0 && !changedFiles) {
        return {
          ok: false,
          action: "undo",
          taskId: item.taskId,
          message: summary,
          snapshot: this.snapshot(),
          undo: undoReport,
        };
      }

      const now = this.nowIso();
      item.snapshotIds = item.snapshotIds.filter((id) => !undoneIds.includes(id));
      // A task that is only partly undone is not shown as undone.
      if (!failureError && !stays) {
        item.status = "undone";
        item.undoneAt = now;
      }
      item.updatedAt = now;
      item.nextDecision = null;
      item.lastUndoSummary = cleanText(summary);
      this.lastActionableTaskId = item.taskId;
      this.updatedAt = now;
      this.emit();
      await this.persist();

      return {
        ok: !failureError && results.some((result) => result.ok),
        action: "undo",
        taskId: item.taskId,
        message: summary,
        snapshot: this.snapshot(),
        undo: undoReport,
      };
    }

    if (item.missionId && this.deps.rollbackMission) {
      const rolledBack = await this.deps.rollbackMission(item.missionId);
      if (rolledBack) {
        const now = this.nowIso();
        item.status = "undone";
        item.undoneAt = now;
        item.updatedAt = now;
        item.lastUndoSummary = `Rolled back mission "${item.title}" to checkpoint.`;
        this.lastActionableTaskId = item.taskId;
        this.updatedAt = now;
        this.emit();
        await this.persist();
        return {
          ok: true,
          action: "undo",
          taskId: item.taskId,
          message: item.lastUndoSummary,
          snapshot: this.snapshot(),
        };
      }
    }

    return {
      ok: false,
      action: "undo",
      taskId: item.taskId,
      message: `No reversible snapshot is bound to "${item.title}".`,
      snapshot: this.snapshot(),
    };
  }

  /** Resolves the pending decision on the bound task (or matching `decisionId`). */
  async resolveDecision(
    options: {
      taskId?: string;
      decisionId?: string;
      allow?: boolean;
      option?: string;
    } & MissionInboxActionContext = {},
  ): Promise<MissionInboxActResult> {
    const allowed =
      typeof options.allow === "boolean"
        ? options.allow
        : options.option
          ? !/^(deny|cancel|no|reject|stop)$/i.test(options.option.trim())
          : true;

    const matchingRecoveryById = options.decisionId
      ? this.recoveryProposals.find(
          (entry) =>
            entry.status === "pending" &&
            (entry.proposalId === options.decisionId || entry.approvalId === options.decisionId),
        )
      : undefined;
    if (matchingRecoveryById) {
      const res = await this.decideHybridRecovery(matchingRecoveryById.proposalId, {
        allow: allowed,
        source: options.source,
        deviceName: options.deviceName,
      });
      return { ...res, action: "decide" };
    }

    let item = options.decisionId
      ? this.items.find(
          (entry) =>
            entry.nextDecision?.id === options.decisionId ||
            entry.nextDecision?.proposalId === options.decisionId ||
            entry.nextDecision?.approvalId === options.decisionId,
        )
      : undefined;
    if (!item) {
      const targetId = this.resolveTargetTaskId(options.taskId);
      item = this.findItem(targetId);
    }
    if (!item || !item.nextDecision || item.nextDecision.resolvedAt) {
      return {
        ok: false,
        action: "decide",
        taskId: item?.taskId ?? null,
        message: "No pending decision is waiting for an answer.",
        snapshot: this.snapshot(),
      };
    }

    if (item.nextDecision.proposalId) {
      const pendingProp = this.recoveryProposals.find(
        (entry) =>
          entry.proposalId === item?.nextDecision?.proposalId && entry.status === "pending",
      );
      if (pendingProp) {
        const res = await this.decideHybridRecovery(pendingProp.proposalId, {
          allow: allowed,
          source: options.source,
          deviceName: options.deviceName,
        });
        return { ...res, action: "decide" };
      }
    }

    const decision = cloneDecision(item.nextDecision) as MissionInboxDecision;
    const ctx: MissionInboxActionContext = {
      source: options.source ?? "desktop",
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    };

    if (decision.approvalId && this.deps.answerApproval) {
      const answer = await this.deps.answerApproval(decision.approvalId, allowed, ctx);
      if (answer !== "settled") {
        return {
          ok: false,
          action: "decide",
          taskId: item.taskId,
          message:
            answer === "refused"
              ? "That approval can only be answered at the PC."
              : "That approval was already answered or is no longer open.",
          ...(answer === "refused" ? { statusCode: 403 } : {}),
          snapshot: this.snapshot(),
        };
      }
    }

    if (this.deps.onDecisionResolved) {
      await this.deps.onDecisionResolved(
        decision,
        {
          ...(typeof options.allow === "boolean" ? { allowed: options.allow } : { allowed }),
          ...(options.option ? { option: options.option } : {}),
        },
        ctx,
      );
    }

    const now = this.nowIso();
    item.nextDecision = null;
    item.status = allowed ? "running" : "stopped";
    if (!allowed) item.stoppedAt = now;
    item.updatedAt = now;
    this.lastActionableTaskId = item.taskId;
    this.updatedAt = now;
    this.emit();
    await this.persist();

    const label = options.option?.trim() || (allowed ? "Approved" : "Denied");
    return {
      ok: true,
      action: "decide",
      taskId: item.taskId,
      message: `${label} decision for "${item.title}".`,
      snapshot: this.snapshot(),
      decisionResolved: {
        decisionId: decision.id,
        allowed,
        ...(options.option ? { option: options.option } : {}),
      },
    };
  }

  /** Unified action entrypoint shared by Station API, Desktop Mission Control IPC, CLI, and Voice. */
  async act(
    request: MissionInboxActRequest,
    ctx: MissionInboxActionContext = {},
  ): Promise<MissionInboxActResult> {
    switch (request.action) {
      case "where_were_we": {
        const report = this.whereWereWe(request.taskId);
        return {
          ok: true,
          action: "where_were_we",
          taskId: report.taskId,
          message: report.spokenSummary,
          whereWereWe: report,
          snapshot: this.snapshot(),
        };
      }
      case "stop":
        return this.stopActiveTask({ taskId: request.taskId, ...ctx });
      case "undo":
        return this.undoActiveTask({ taskId: request.taskId, ...ctx });
      case "decide":
        return this.resolveDecision({
          taskId: request.taskId,
          decisionId: request.decisionId,
          allow: request.allow,
          option: request.option,
          ...ctx,
        });
      case "decide_recovery":
        return this.decideHybridRecovery(request.proposalId ?? request.decisionId ?? "", {
          allow: request.allow ?? true,
          ...ctx,
        });
      default:
        return {
          ok: false,
          action: "where_were_we",
          taskId: null,
          message: `Unknown Mission Inbox action "${String((request as { action?: unknown }).action)}".`,
          snapshot: this.snapshot(),
        };
    }
  }

  /** Mirrors an open `ApprovalDesk` approval card into the unified Mission Inbox. */
  async syncFromApprovalCard(card: ApprovalCard): Promise<void> {
    const taskId = `mission:${card.missionId}`;
    // Both changes are made before anything is awaited (each method changes the inbox before
    // its save). The daemon neither waits for this nor for the `clearDecision` that follows
    // an answer, and a phone can answer while the task's save is still under way. Awaiting
    // that save first let the clear find no question, then put up the question already
    // answered, and queue its save after a `flush()` had returned.
    const saves: Promise<unknown>[] = [];
    if (!this.findItem(taskId)) {
      saves.push(
        this.upsertTask({
          taskId,
          missionId: card.missionId,
          title: card.mission,
          summary: `${card.title} on ${card.where}`,
          status: "waiting_decision",
          progress: `Step ${card.step}/${card.steps}`,
          source: "mission",
        }),
      );
    }
    saves.push(
      this.setNextDecision({
        taskId,
        id: `approval:${card.id}`,
        kind: "approval",
        prompt: `Allow step ${card.step}/${card.steps} ("${card.title}") on ${card.where}? ${card.reason}`,
        options: ["Allow", "Deny"],
        approvalId: card.id,
        // A sensitive card is the PC's alone to answer; the decision says so on every surface.
        ...(card.sensitive === true ? { sensitive: true, pcOnly: true } : {}),
        createdAt: card.askedAt,
      }),
    );
    await Promise.all(saves);
  }

  /** Expires any pending hybrid recovery proposals for a mission (e.g. on cancel, resume, or rollback). */
  async expireRecoveryProposalsForMission(
    missionId: string,
    reason = "mission-cleared",
  ): Promise<number> {
    const needle = cleanText(missionId, 120);
    if (!needle) return 0;
    const now = this.nowIso();
    const resolvedVia = cleanText(reason, 120) || "mission-cleared";
    let expiredCount = 0;
    const expiredIds = new Set<string>();
    for (const proposal of this.recoveryProposals) {
      if (proposal.missionId === needle && proposal.status === "pending") {
        proposal.status = "expired";
        proposal.resolvedAt = now;
        proposal.resolvedVia = resolvedVia;
        expiredIds.add(proposal.proposalId);
        if (proposal.approvalId) expiredIds.add(proposal.approvalId);
        expiredCount += 1;
      }
    }
    if (expiredCount === 0) return 0;
    for (const item of this.items) {
      if (
        item.nextDecision &&
        ((item.nextDecision.proposalId && expiredIds.has(item.nextDecision.proposalId)) ||
          expiredIds.has(item.nextDecision.id) ||
          (item.nextDecision.approvalId && expiredIds.has(item.nextDecision.approvalId)))
      ) {
        item.nextDecision = null;
        item.updatedAt = now;
      }
    }
    this.updatedAt = now;
    this.emit();
    await this.persist();
    return expiredCount;
  }

  /** Syncs a durable mission state update (`MissionBoard`) into the unified Mission Inbox. */
  async syncFromMission(mission: DurableMission | PinnedMissionView): Promise<void> {
    const taskId = `mission:${mission.id}`;
    const doneSteps = mission.steps.filter((step) => step.state === "done").length;
    const totalSteps = mission.steps.length;
    const missionHasPendingRecovery = mission.steps.some(
      (step) => step.pendingRecovery?.status === "pending",
    );
    // Every change below is made before anything is awaited (each method changes the inbox
    // before its save). The board does not wait for this, and sends the next change as soon
    // as it has one: awaiting a save in between let an earlier change land after a later
    // one, and queued saves after a `flush()` had returned.
    const saves: Promise<unknown>[] = [];
    if (mission.state !== "blocked") {
      // If a mission left blocked state (cancel/resume/rollback), expire stale proposals so
      // phone/watch never keep showing dead recovery prompts.
      saves.push(this.expireRecoveryProposalsForMission(mission.id, `mission:${mission.state}`));
    }
    const hasPendingRecovery =
      missionHasPendingRecovery ||
      this.recoveryProposals.some(
        (entry) => entry.missionId === mission.id && entry.status === "pending",
      );
    const mappedStatus: MissionInboxStatus =
      mission.state === "running" || mission.state === "planned"
        ? "running"
        : mission.state === "awaiting_approval"
          ? "waiting_decision"
          : mission.state === "blocked"
            ? hasPendingRecovery
              ? "waiting_decision"
              : "paused"
            : mission.state === "completed"
              ? "completed"
              : "stopped";

    saves.push(
      this.upsertTask({
        taskId,
        missionId: mission.id,
        title: mission.title,
        summary: mission.goal || mission.note || "",
        status: mappedStatus,
        progress: totalSteps > 0 ? `Step ${doneSteps}/${totalSteps}` : mappedStatus,
        source: "mission",
      }),
    );

    for (let i = 0; i < mission.steps.length; i += 1) {
      const step = mission.steps[i];
      if (!step || step.state !== "done") continue;
      saves.push(
        this.recordVerifiedOutcome({
          taskId,
          id: `mission-step:${mission.id}:${i}`,
          label: `Step ${i + 1}: ${step.title}`,
          detail: "outputPreview" in step ? step.outputPreview : step.output.slice(-240),
          verifiedAt: step.finishedAt ?? this.nowIso(),
        }),
      );
    }
    await Promise.all(saves);
  }
}

let defaultMissionInbox: MissionInboxStore | null = null;

/** Registers the active daemon's Mission Inbox so desktop Mission Control reads the same store. */
export function setDefaultMissionInbox(store: MissionInboxStore | null): void {
  defaultMissionInbox = store;
}

/** Returns the active daemon's canonical Mission Inbox store, or null if none is running. */
export function getDefaultMissionInbox(): MissionInboxStore | null {
  return defaultMissionInbox;
}
