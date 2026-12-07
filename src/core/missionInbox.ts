import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type {
  MissionInboxActRequest,
  MissionInboxActResult,
  MissionInboxDecision,
  MissionInboxDecisionKind,
  MissionInboxDraftOutcome,
  MissionInboxItem,
  MissionInboxObjective,
  MissionInboxSnapshot,
  MissionInboxSource,
  MissionInboxStatus,
  MissionInboxUndoReport,
  MissionInboxVerifiedOutcome,
  WhereWereWeReport,
} from "../shared/missionInbox.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ApprovalCard } from "./missionApproval.ts";
import type { DurableMission, PinnedMissionView } from "./missionPlan.ts";
import { SealedDocument } from "./sealedFile.ts";
import type { SnapshotUndoManager, UndoResult } from "./snapshotUndo.ts";

export type {
  MissionInboxActRequest,
  MissionInboxActResult,
  MissionInboxDecision,
  MissionInboxDecisionKind,
  MissionInboxDraftOutcome,
  MissionInboxItem,
  MissionInboxObjective,
  MissionInboxSnapshot,
  MissionInboxSource,
  MissionInboxStatus,
  MissionInboxUndoReport,
  MissionInboxVerifiedOutcome,
  WhereWereWeReport,
};

const MAX_ITEMS = 50;
const MAX_OUTCOMES_PER_ITEM = 40;
const MAX_SNAPSHOTS_PER_ITEM = 25;
const MAX_TEXT_CHARS = 400;
const MAX_TITLE_CHARS = 140;

const StatusSchema = z.enum([
  "running",
  "waiting_decision",
  "paused",
  "completed",
  "stopped",
  "undone",
  "failed",
]);

const SourceSchema = z.enum(["desktop", "phone", "voice", "cli", "mission"]);

const VerifiedOutcomeSchema = z.object({
  id: z.string().min(1).max(80),
  taskId: z.string().min(1).max(120),
  label: z.string().min(1).max(MAX_TITLE_CHARS),
  detail: z.string().max(MAX_TEXT_CHARS),
  verifiedAt: z.string(),
  artifactPath: z.string().max(400).optional(),
});

const DraftOutcomeSchema = z.object({
  id: z.string().min(1).max(80),
  taskId: z.string().min(1).max(120),
  label: z.string().min(1).max(MAX_TITLE_CHARS),
  detail: z.string().max(MAX_TEXT_CHARS),
  createdAt: z.string(),
});

const DecisionSchema = z.object({
  id: z.string().min(1).max(120),
  taskId: z.string().min(1).max(120),
  kind: z.enum(["approval", "clarification", "review"]),
  prompt: z.string().min(1).max(MAX_TEXT_CHARS),
  options: z.array(z.string().min(1).max(80)).max(8),
  approvalId: z.string().max(120).optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
  resolution: z.string().max(200).optional(),
});

const ItemSchema = z.object({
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
});

const PersistedSchema = z.object({
  version: z.literal(1),
  lastActionableTaskId: z.string().nullable(),
  updatedAt: z.string(),
  items: z.array(ItemSchema),
});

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
  /** Called when stopping a task so active runs / brain turns / background jobs halt cleanly. */
  onStopTask?: (
    task: MissionInboxItem,
    ctx: MissionInboxActionContext,
  ) => Promise<void> | void;
  /** Called when stopping a durable mission bound by `missionId`. */
  stopMission?: (
    missionId: string,
    ctx: MissionInboxActionContext,
  ) => Promise<boolean> | boolean;
  /** Called when rolling back a durable mission without file snapshots. */
  rollbackMission?: (missionId: string) => Promise<boolean> | boolean;
  /** Settles an open `ApprovalDesk` approval card by ID when resolving a decision. */
  answerApproval?: (
    approvalId: string,
    allowed: boolean,
    ctx: MissionInboxActionContext,
  ) => Promise<boolean> | boolean;
  /** Called after any non-approval decision (clarification/review) is resolved. */
  onDecisionResolved?: (
    decision: MissionInboxDecision,
    resolution: { allowed?: boolean; option?: string },
    ctx: MissionInboxActionContext,
  ) => Promise<void> | void;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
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
  createdAt?: string;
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
      const parsed = PersistedSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        console.warn("[mission-inbox] saved state is unreadable; starting fresh.");
        return;
      }
      this.items = parsed.data.items.slice(0, MAX_ITEMS).map(cloneItem);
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
      items: this.items.map(cloneItem),
      lastActionableTaskId: this.lastActionableTaskId,
      updatedAt: this.updatedAt,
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
      createdAt: now,
    };
    item.nextDecision = decision;
    if (item.status === "running" || item.status === "paused") {
      item.status = "waiting_decision";
    }
    item.updatedAt = now;
    this.lastActionableTaskId = item.taskId;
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
   * Stops the exact bound task (`lastActionableTaskId` or explicit `taskId`),
   * halting active missions/runs and broadcasting the transition across desktop & phone.
   * Keeps `lastActionableTaskId` pointed at this task so an immediate "undo that" rolls it back!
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

    try {
      await this.deps.onStopTask?.(cloneItem(item), ctx);
    } catch (error) {
      console.warn("[mission-inbox] onStopTask hook failed:", error);
    }
    if (item.missionId && this.deps.stopMission) {
      try {
        await this.deps.stopMission(item.missionId, ctx);
      } catch (error) {
        console.warn("[mission-inbox] stopMission hook failed:", error);
      }
    }

    const now = this.nowIso();
    item.status = "stopped";
    item.stoppedAt = now;
    item.updatedAt = now;
    // Preserve binding to this exact task so "undo that" right after "stop that" acts on it!
    this.lastActionableTaskId = item.taskId;
    this.updatedAt = now;
    this.emit();
    await this.persist();

    return {
      ok: true,
      action: "stop",
      taskId: item.taskId,
      message: `Stopped "${item.title}".`,
      snapshot: this.snapshot(),
    };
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

    if (item.status === "undone" && item.snapshotIds.length === 0) {
      return {
        ok: false,
        action: "undo",
        taskId: item.taskId,
        message: `"${item.title}" was already undone.`,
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
      const restoredPaths: string[] = [];
      const removedPaths: string[] = [];
      const skippedPaths: { path: string; reason: string }[] = [];
      const undoneIds: string[] = [];
      let failureError: string | undefined;

      for (const snapshotId of toUndo) {
        try {
          const result = await undoFn(snapshotId, cloneItem(item));
          if (!result.ok) {
            failureError = result.error ?? `Undo failed for snapshot ${snapshotId}.`;
            break;
          }
          undoneIds.push(snapshotId);
          restoredPaths.push(...result.restoredPaths);
          removedPaths.push(...result.removedPaths);
          skippedPaths.push(...result.skippedPaths);
        } catch (error) {
          failureError = error instanceof Error ? error.message : String(error);
          break;
        }
      }

      const undoReport: MissionInboxUndoReport = {
        snapshotIds: undoneIds,
        restoredPaths,
        removedPaths,
        skippedPaths,
        ...(failureError ? { error: failureError } : {}),
      };

      if (failureError && undoneIds.length === 0) {
        return {
          ok: false,
          action: "undo",
          taskId: item.taskId,
          message: `Could not undo "${item.title}": ${failureError}`,
          snapshot: this.snapshot(),
          undo: undoReport,
        };
      }

      const now = this.nowIso();
      item.snapshotIds = item.snapshotIds.filter((id) => !undoneIds.includes(id));
      item.status = "undone";
      item.undoneAt = now;
      item.updatedAt = now;
      item.nextDecision = null;
      const totalChanged = restoredPaths.length + removedPaths.length;
      const summary =
        totalChanged > 0
          ? `Undid "${item.title}": restored ${restoredPaths.length} file(s), removed ${removedPaths.length} file(s).`
          : `Undid "${item.title}" (${undoneIds.length} snapshot${undoneIds.length === 1 ? "" : "s"}).`;
      item.lastUndoSummary = summary;
      this.lastActionableTaskId = item.taskId;
      this.updatedAt = now;
      this.emit();
      await this.persist();

      return {
        ok: !failureError,
        action: "undo",
        taskId: item.taskId,
        message: failureError ? `${summary} Partial error: ${failureError}` : summary,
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
    let item = options.decisionId
      ? this.items.find(
          (entry) =>
            entry.nextDecision?.id === options.decisionId ||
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

    const decision = cloneDecision(item.nextDecision) as MissionInboxDecision;
    const ctx: MissionInboxActionContext = {
      source: options.source ?? "desktop",
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
    };
    const allowed =
      typeof options.allow === "boolean"
        ? options.allow
        : options.option
          ? !/^(deny|cancel|no|reject|stop)$/i.test(options.option.trim())
          : true;

    if (decision.approvalId && this.deps.answerApproval) {
      const settled = await this.deps.answerApproval(decision.approvalId, allowed, ctx);
      if (!settled) {
        return {
          ok: false,
          action: "decide",
          taskId: item.taskId,
          message: "That approval was already answered or is no longer open.",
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
    const existing = this.findItem(taskId);
    if (!existing) {
      await this.upsertTask({
        taskId,
        missionId: card.missionId,
        title: card.mission,
        summary: `${card.title} on ${card.where}`,
        status: "waiting_decision",
        progress: `Step ${card.step}/${card.steps}`,
        source: "mission",
      });
    }
    await this.setNextDecision({
      taskId,
      id: `approval:${card.id}`,
      kind: "approval",
      prompt: `Allow step ${card.step}/${card.steps} ("${card.title}") on ${card.where}? ${card.reason}`,
      options: ["Allow", "Deny"],
      approvalId: card.id,
      createdAt: card.askedAt,
    });
  }

  /** Syncs a durable mission state update (`MissionBoard`) into the unified Mission Inbox. */
  async syncFromMission(mission: DurableMission | PinnedMissionView): Promise<void> {
    const taskId = `mission:${mission.id}`;
    const doneSteps = mission.steps.filter((step) => step.state === "done").length;
    const totalSteps = mission.steps.length;
    const mappedStatus: MissionInboxStatus =
      mission.state === "running" || mission.state === "planned"
        ? "running"
        : mission.state === "awaiting_approval"
          ? "waiting_decision"
          : mission.state === "blocked"
            ? "paused"
            : mission.state === "completed"
              ? "completed"
              : "stopped";

    await this.upsertTask({
      taskId,
      missionId: mission.id,
      title: mission.title,
      summary: mission.goal || mission.note || "",
      status: mappedStatus,
      progress: totalSteps > 0 ? `Step ${doneSteps}/${totalSteps}` : mappedStatus,
      source: "mission",
    });

    for (let i = 0; i < mission.steps.length; i += 1) {
      const step = mission.steps[i];
      if (!step || step.state !== "done") continue;
      await this.recordVerifiedOutcome({
        taskId,
        id: `mission-step:${mission.id}:${i}`,
        label: `Step ${i + 1}: ${step.title}`,
        detail: "outputPreview" in step ? step.outputPreview : step.output.slice(-240),
        verifiedAt: step.finishedAt ?? this.nowIso(),
      });
    }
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
