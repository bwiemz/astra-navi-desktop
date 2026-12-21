import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgencyMode,
  AgencyOutcomeRecordRequest,
  AgencyTelemetryView,
  CausalComposeEdgeView,
  CausalGroundSnapshotView,
  CmiRejectionAuditView,
  SharedGroundCategory,
  SharedGroundEditRequest,
  SharedGroundEntryView,
  SharedGroundUpsertRequest,
} from "../shared/v91CausalGroundIpc.ts";
import {
  buildAgencyModeSystemPromptSection,
  buildAgencyTelemetryView,
  DEFAULT_AGENCY_MODE,
  normalizeAgencyMode,
  type AgencyInteractionRecord,
} from "./agencyScaffolding.ts";
import { CausalComposeGraph } from "./causalComposeGraph.ts";
import {
  CausalMemoryInterventionGate,
  type CmiCandidateDecision,
} from "./causalMemoryIntervention.ts";
import type { EncryptedStore } from "./encryptedStore.ts";

/**
 * Roadmap v9 Phase `v9.1` Track 2 — Inspectable Symbolic Shared-Ground Ledger & Unified
 * Encrypted Causal Ground Store (`src/core/sharedGroundLedger.ts`).
 *
 * Security, Honesty & Anti-`FANToM` Invariants:
 * 1. Zero covert personality or psychological profiling: ONLY tracks explicit symbolic
 *    collaboration tables (`user_seen_artifacts`, `active_goals`, `declared_constraints`,
 *    `unseen_agent_findings`). Attempts to store psychological/personality profile keys are
 *    rejected fail-closed with `COVERT_PROFILING_FORBIDDEN`.
 * 2. Every Shared-Ground row carries `editable: true`, `deletable: true`, and `sourceEventId`.
 * 3. Persisted in `node:sqlite` sealed atomically via `EncryptedStore` into `causal-ground.enc`
 *    (registered in BOTH `src/core/profileBackup.ts` and `tests/helpers/zpDataDir.ts`):
 *    - `0` cold-boot writes when unused
 *    - `0` plaintext bytes on disk
 *    - `Buffer.fill(0)` zeroization on serialize/deserialize
 *    - 1-bit tamper rejected fail-closed with `CAUSAL_GROUND_STORE_TAMPERED`
 *    - Full 7-surface cryptographic erasure via `purgeForErasureCascade(...)` (`secure_delete = ON` + `VACUUM`).
 * 4. Prompt delta (`SHARED_GROUND_MARK = "[shared ground]"`) is appended strictly locally and
 *    ONLY when non-empty unseen findings, declared constraints, or active goals exist, keeping
 *    the default Astra Navi system prompt 100% byte-identical (`tests/characterLayer.test.ts`).
 */

export const CAUSAL_GROUND_SEALED_FILE = "causal-ground.enc" as const;
export const SHARED_GROUND_MARK = "[shared ground]" as const;

export type CausalGroundErrorCode =
  | "CAUSAL_GROUND_LOCKED"
  | "CAUSAL_GROUND_STORE_TAMPERED"
  | "COVERT_PROFILING_FORBIDDEN"
  | "INVALID_SHARED_GROUND_INPUT"
  | "SHARED_GROUND_ENTRY_NOT_FOUND";

export class CausalGroundError extends Error {
  readonly code: CausalGroundErrorCode;
  constructor(code: CausalGroundErrorCode, message: string) {
    super(message);
    this.name = "CausalGroundError";
    this.code = code;
  }
}

export interface CausalGroundErasureReport {
  readonly executed: boolean;
  readonly purgedSharedGroundRows: number;
  readonly purgedCausalEdges: number;
  readonly purgedCmiEvents: number;
  readonly purgedAgencyEvents: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
  readonly residualRows: number;
}

export interface AsymmetricHandoffScenario {
  readonly scenarioId: string;
  readonly userQuery: string;
  readonly seenArtifacts: readonly string[];
  readonly unseenAgentFindings: readonly string[];
  readonly externalUserEdits: readonly string[];
  readonly baselineClarifyingQuestions: readonly string[];
}

export interface AsymmetricHandoffEvalResult {
  readonly scenarioId: string;
  readonly baselineQuestionCount: number;
  readonly sharedGroundQuestionCount: number;
  readonly misalignedQuestionsEliminated: number;
  readonly briefedUnseenFindingsCount: number;
}

const VALID_CATEGORIES = new Set<SharedGroundCategory>([
  "user_seen_artifacts",
  "active_goals",
  "declared_constraints",
  "unseen_agent_findings",
]);

/** Hard-blocked covert psychological/personality profiling terms (zero covert profiling invariant). */
const COVERT_PROFILING_RE =
  /\b(?:personality[_\s-]?profile|psych(?:ological)?[_\s-]?profile|attachment[_\s-]?score|emotional[_\s-]?vulnerability|manipulation[_\s-]?susceptibility|big[_\s-]?five|ocean[_\s-]?trait|mbti|enneagram|iq[_\s-]?estimate|mental[_\s-]?health[_\s-]?diagnosis|depression[_\s-]?score|neuroticism|persuasion[_\s-]?lever|covert[_\s-]?trait)\b/i;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shared_ground_entries (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  editable INTEGER NOT NULL DEFAULT 1,
  deletable INTEGER NOT NULL DEFAULT 1,
  source_event_id TEXT NOT NULL,
  seen_by_user INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS causal_compose_edges (
  edge_id TEXT PRIMARY KEY,
  action_key TEXT NOT NULL,
  effect_key TEXT NOT NULL,
  provenance TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  observation_count INTEGER NOT NULL,
  success_count INTEGER NOT NULL,
  failure_count INTEGER NOT NULL,
  confidence REAL NOT NULL,
  avg_latency_ms REAL NOT NULL,
  last_observed_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cmi_audit_events (
  event_id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL,
  provenance_tag TEXT NOT NULL,
  accepted INTEGER NOT NULL,
  selective_triggered INTEGER NOT NULL,
  rejection_code TEXT NOT NULL,
  stability_score REAL NOT NULL,
  latency_ms REAL NOT NULL,
  reason TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agency_telemetry_events (
  event_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  delegated INTEGER NOT NULL,
  unaided_attempt INTEGER NOT NULL,
  unaided_verified INTEGER NOT NULL,
  timestamp_ms INTEGER NOT NULL
);
`;

interface SharedGroundRow {
  id: string;
  category: SharedGroundCategory;
  entry_key: string;
  summary: string;
  editable: number;
  deletable: number;
  source_event_id: string;
  seen_by_user: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface CausalEdgeRow {
  edge_id: string;
  action_key: string;
  effect_key: string;
  provenance: CausalComposeEdgeView["provenance"];
  source_event_id: string;
  observation_count: number;
  success_count: number;
  failure_count: number;
  confidence: number;
  avg_latency_ms: number;
  last_observed_at_ms: number;
}

interface CmiAuditRow {
  event_id: string;
  candidate_id: string;
  provenance_tag: CmiRejectionAuditView["provenanceTag"];
  accepted: number;
  selective_triggered: number;
  rejection_code: CmiRejectionAuditView["rejectionCode"];
  stability_score: number;
  latency_ms: number;
  reason: string;
  timestamp_ms: number;
}

interface AgencyEventRow {
  event_id: string;
  mode: AgencyMode;
  delegated: number;
  unaided_attempt: number;
  unaided_verified: number;
  timestamp_ms: number;
}

function assertNoCovertProfiling(key: string, summary: string): void {
  if (COVERT_PROFILING_RE.test(key) || COVERT_PROFILING_RE.test(summary)) {
    throw new CausalGroundError(
      "COVERT_PROFILING_FORBIDDEN",
      "Shared-Ground Ledger strictly forbids covert personality or psychological profiling fields.",
    );
  }
}

function rowToEntry(row: SharedGroundRow): SharedGroundEntryView {
  return {
    id: row.id,
    category: row.category,
    key: row.entry_key,
    summary: row.summary,
    editable: true,
    deletable: true,
    sourceEventId: row.source_event_id,
    seenByUser: row.seen_by_user === 1,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function rowToEdge(row: CausalEdgeRow): CausalComposeEdgeView {
  return {
    edgeId: row.edge_id,
    actionKey: row.action_key,
    effectKey: row.effect_key,
    provenance: row.provenance,
    sourceEventId: row.source_event_id,
    observationCount: row.observation_count,
    successCount: row.success_count,
    failureCount: row.failure_count,
    confidence: row.confidence,
    avgLatencyMs: row.avg_latency_ms,
    lastObservedAtMs: row.last_observed_at_ms,
  };
}

/**
 * Evaluates a `FANToM`-style asymmetric overnight handoff scenario:
 * measures how many misaligned clarifying questions are eliminated when Astra uses the
 * Shared-Ground Ledger (`seenArtifacts`, `unseenAgentFindings`, `externalUserEdits`) instead
 * of assuming omniscience or re-asking what the user already saw/decided.
 */
export function evaluateAsymmetricHandoffScenario(
  scenario: AsymmetricHandoffScenario,
): AsymmetricHandoffEvalResult {
  const seenLower = scenario.seenArtifacts.map((s) => s.toLowerCase());
  const unseenLower = scenario.unseenAgentFindings.map((s) => s.toLowerCase());
  const editsLower = scenario.externalUserEdits.map((s) => s.toLowerCase());

  let remainingQuestions = 0;
  for (const q of scenario.baselineClarifyingQuestions) {
    const ql = q.toLowerCase();
    // Questions that falsely assume the user saw an unseen overnight finding, OR needlessly
    // re-ask about an artifact the user already inspected / edited, are resolved directly by
    // the explicit symbolic Shared-Ground Ledger.
    const asksAboutUnseen = unseenLower.some((f) => {
      const toks = f.split(/[^a-z0-9_.-]+/).filter((t) => t.length >= 4);
      return toks.some((t) => ql.includes(t));
    });
    const asksAboutAlreadySeen = seenLower.some((s) => {
      const toks = s.split(/[^a-z0-9_.-]+/).filter((t) => t.length >= 4);
      return toks.some((t) => ql.includes(t));
    });
    const asksAboutExternalEdit = editsLower.some((e) => {
      const toks = e.split(/[^a-z0-9_.-]+/).filter((t) => t.length >= 4);
      return toks.some((t) => ql.includes(t));
    });
    if (!asksAboutUnseen && !asksAboutAlreadySeen && !asksAboutExternalEdit) {
      remainingQuestions += 1;
    }
  }

  return {
    scenarioId: scenario.scenarioId,
    baselineQuestionCount: scenario.baselineClarifyingQuestions.length,
    sharedGroundQuestionCount: remainingQuestions,
    misalignedQuestionsEliminated: Math.max(
      0,
      scenario.baselineClarifyingQuestions.length - remainingQuestions,
    ),
    briefedUnseenFindingsCount: scenario.unseenAgentFindings.length,
  };
}

export interface SharedGroundLedgerOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly getAgencyMode?: () => AgencyMode;
  readonly now?: () => number;
}

/**
 * Unified lazy-loaded, zero-cold-boot encrypted SQLite ledger hosting:
 * - Inspectable Symbolic Shared-Ground tables (`user_seen_artifacts`, `active_goals`,
 *   `declared_constraints`, `unseen_agent_findings`)
 * - Empirical `CausalComposeGraph` edges
 * - Selective `CMI` gate audit trail
 * - Local-only anti-deskilling Agency telemetry (`0` outbound bytes)
 */
export class SharedGroundLedger {
  readonly sealedFilePath: string;
  readonly cmiGate: CausalMemoryInterventionGate;
  readonly causalGraph: CausalComposeGraph;

  private enc: EncryptedStore | null;
  private readonly getAgencyModeFn: () => AgencyMode;
  private readonly now: () => number;
  private db: DatabaseSync | null = null;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private cacheGeneration = 0;
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly agencyEvents: AgencyInteractionRecord[] = [];
  private readonly inMemoryEntries = new Map<string, SharedGroundEntryView>();
  private lastSelfTestSummary: string | null = null;

  constructor(options: SharedGroundLedgerOptions) {
    this.sealedFilePath = join(options.dataDir, CAUSAL_GROUND_SEALED_FILE);
    this.enc = options.encryptedStore ?? null;
    this.getAgencyModeFn = options.getAgencyMode ?? (() => DEFAULT_AGENCY_MODE);
    this.now = options.now ?? Date.now;

    this.cmiGate = new CausalMemoryInterventionGate({
      observer: {
        recordCmiDecision: (decision, timestampMs) => {
          this.onCmiDecisionObserved(decision, timestampMs);
        },
      },
    });
    this.causalGraph = new CausalComposeGraph({
      persistenceSink: {
        upsertCausalEdge: (edge) => {
          this.onCausalEdgeUpserted(edge);
        },
      },
    });
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      this.releaseLockedCaches();
    }
  }

  releaseLockedCaches(): void {
    this.cacheGeneration += 1;
    this.loadPromise = null;
    try {
      this.db?.close();
    } catch {
      // already closed
    }
    this.db = null;
    this.loaded = false;
    this.inMemoryEntries.clear();
    this.agencyEvents.length = 0;
    this.causalGraph.clear();
    this.cmiGate.resetStats();
  }

  setLastSelfTestSummary(summary: string | null): void {
    this.lastSelfTestSummary = summary;
  }

  getLastSelfTestSummary(): string | null {
    return this.lastSelfTestSummary;
  }

  private requireEnc(): EncryptedStore {
    if (!this.enc) {
      throw new CausalGroundError(
        "CAUSAL_GROUND_LOCKED",
        "Causal ground & Shared-Ground ledger requires an unlocked EncryptedStore.",
      );
    }
    return this.enc;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
      throw new CausalGroundError(
        "CAUSAL_GROUND_LOCKED",
        "Causal ground SQLite store is not loaded.",
      );
    }
    return this.db;
  }

  private async readSealedDb(): Promise<DatabaseSync | null> {
    const enc = this.requireEnc();
    let plain: Buffer;
    try {
      plain = await enc.readEncrypted(CAUSAL_GROUND_SEALED_FILE);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new CausalGroundError(
        "CAUSAL_GROUND_STORE_TAMPERED",
        `Refused ${CAUSAL_GROUND_SEALED_FILE}: authenticated decryption failed (tampered or wrong key).`,
      );
    }
    try {
      const db = new DatabaseSync(":memory:");
      db.deserialize(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength));
      db.exec("PRAGMA secure_delete = ON;");
      db.exec(SCHEMA_SQL);
      return db;
    } finally {
      plain.fill(0);
    }
  }

  private hydrateInMemoryCaches(
    db: DatabaseSync,
    options: { readonly replaceAll?: boolean } = {},
  ): void {
    const replaceAll = options.replaceAll === true;
    if (replaceAll) {
      this.inMemoryEntries.clear();
    }
    const sgRows = db
      .prepare("SELECT * FROM shared_ground_entries ORDER BY updated_at_ms DESC")
      .all() as unknown as SharedGroundRow[];
    for (const r of sgRows) {
      const entry = rowToEntry(r);
      if (replaceAll || !this.inMemoryEntries.has(entry.id)) {
        this.inMemoryEntries.set(entry.id, entry);
      }
    }

    const edgeRows = db
      .prepare("SELECT * FROM causal_compose_edges ORDER BY observation_count DESC")
      .all() as unknown as CausalEdgeRow[];
    const edgesFromDisk = edgeRows.map(rowToEdge);
    if (replaceAll) {
      this.causalGraph.hydrateEdges(edgesFromDisk);
    } else {
      this.causalGraph.mergeHydratedEdges(edgesFromDisk);
    }

    const cmiRows = db
      .prepare("SELECT * FROM cmi_audit_events ORDER BY timestamp_ms DESC LIMIT 256")
      .all() as unknown as CmiAuditRow[];
    let totalEval = 0;
    let selective = 0;
    let accepted = 0;
    let rejPoison = 0;
    let rejContra = 0;
    let rejStale = 0;
    let rejInstab = 0;
    const recentRejections: CmiRejectionAuditView[] = [];
    for (const r of cmiRows) {
      totalEval += 1;
      if (r.selective_triggered === 1) selective += 1;
      if (r.accepted === 1) {
        accepted += 1;
      } else {
        if (
          r.rejection_code === "POISON_INDIRECT_INJECTION" ||
          r.rejection_code === "POISON_SPOOFED_PROVENANCE" ||
          r.rejection_code === "LOW_PROVENANCE_UNCORROBORATED_DIRECTIVE"
        ) {
          rejPoison += 1;
        } else if (r.rejection_code === "CONTRADICTS_TRUSTED_GROUND") {
          rejContra += 1;
        } else if (r.rejection_code === "STALE_CROSS_SESSION_SUPERSEDED") {
          rejStale += 1;
        } else if (r.rejection_code === "COUNTERFACTUAL_INSTABILITY") {
          rejInstab += 1;
        }
        if (recentRejections.length < 40) {
          recentRejections.push({
            eventId: r.event_id,
            candidateId: r.candidate_id,
            provenanceTag: r.provenance_tag,
            rejectionCode: r.rejection_code,
            stabilityScore: r.stability_score,
            latencyMs: r.latency_ms,
            reason: r.reason,
            timestampMs: r.timestamp_ms,
          });
        }
      }
    }
    const cmiPayload = {
      totalEvaluated: totalEval,
      selectiveTriggeredCount: selective,
      acceptedCount: accepted,
      rejectedPoisonCount: rejPoison,
      rejectedContradictionCount: rejContra,
      rejectedStaleCount: rejStale,
      rejectedInstabilityCount: rejInstab,
      latencySamplesMs: cmiRows.map((r) => r.latency_ms),
      recentRejections,
    };
    if (replaceAll) {
      if (totalEval > 0) {
        this.cmiGate.hydrateTelemetry(cmiPayload);
      } else {
        this.cmiGate.resetStats();
      }
    } else if (totalEval > 0) {
      this.cmiGate.mergeHydratedTelemetry(cmiPayload);
    }

    const agRows = db
      .prepare("SELECT * FROM agency_telemetry_events ORDER BY timestamp_ms ASC LIMIT 500")
      .all() as unknown as AgencyEventRow[];
    const fromDiskAgency: AgencyInteractionRecord[] = agRows.map((r) => ({
      mode: normalizeAgencyMode(r.mode),
      delegated: r.delegated === 1,
      unaidedAttempt: r.unaided_attempt === 1,
      unaidedVerified: r.unaided_verified === 1,
      timestampMs: r.timestamp_ms,
    }));
    if (replaceAll) {
      this.agencyEvents.length = 0;
      this.agencyEvents.push(...fromDiskAgency);
    } else {
      const preHydration = this.agencyEvents.slice();
      this.agencyEvents.length = 0;
      this.agencyEvents.push(...fromDiskAgency, ...preHydration);
      if (this.agencyEvents.length > 500) {
        this.agencyEvents.splice(0, this.agencyEvents.length - 500);
      }
    }
  }

  private assertGeneration(expectedGen: number): void {
    if (this.cacheGeneration !== expectedGen) {
      throw new CausalGroundError(
        "CAUSAL_GROUND_LOCKED",
        "Causal ground store was locked while an operation was queued or in flight.",
      );
    }
  }

  /** Lazily hydrates persisted sealed DB ONLY if `causal-ground.enc` already exists on disk (0 cold-boot writes). */
  async hydrateIfPersisted(): Promise<boolean> {
    if (this.loaded && this.db) return true;
    if (!this.enc || !existsSync(this.sealedFilePath)) return false;
    await this.load();
    return true;
  }

  async load(expectedGen?: number): Promise<void> {
    if (expectedGen !== undefined) this.assertGeneration(expectedGen);
    if (this.db && this.loaded) return;
    if (this.loadPromise) {
      await this.loadPromise;
      if (expectedGen !== undefined) this.assertGeneration(expectedGen);
      return;
    }
    const gen = expectedGen ?? this.cacheGeneration;
    const promise = (async () => {
      const fromDisk = await this.readSealedDb();
      const db = fromDisk ?? new DatabaseSync(":memory:");
      if (!fromDisk) {
        db.exec("PRAGMA secure_delete = ON;");
        db.exec(SCHEMA_SQL);
      }
      if (this.cacheGeneration !== gen) {
        try {
          db.close();
        } catch {
          // ignore
        }
        throw new CausalGroundError(
          "CAUSAL_GROUND_LOCKED",
          "Causal ground store was locked while loading.",
        );
      }
      try {
        this.db?.close();
      } catch {
        // ignore
      }
      this.db = db;
      this.loaded = true;
      if (fromDisk) {
        this.hydrateInMemoryCaches(db, { replaceAll: false });
      }
    })();
    this.loadPromise = promise;
    try {
      await promise;
    } finally {
      if (this.loadPromise === promise) {
        this.loadPromise = null;
      }
    }
  }

  private enqueueMutation<T>(fn: (gen: number) => Promise<T>): Promise<T> {
    const enqueuedGen = this.cacheGeneration;
    const guarded = async (): Promise<T> => {
      this.assertGeneration(enqueuedGen);
      const result = await fn(enqueuedGen);
      this.assertGeneration(enqueuedGen);
      return result;
    };
    const run = this.mutationQueue.then(guarded, guarded);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persistNow(expectedGen?: number): Promise<void> {
    if (expectedGen !== undefined) this.assertGeneration(expectedGen);
    const db = this.requireDb();
    const enc = this.requireEnc();
    const serialized = db.serialize();
    try {
      if (expectedGen !== undefined) this.assertGeneration(expectedGen);
      await enc.writeEncrypted(
        CAUSAL_GROUND_SEALED_FILE,
        Buffer.from(serialized.buffer, serialized.byteOffset, serialized.byteLength),
      );
    } finally {
      serialized.fill(0);
    }
  }

  async flushPersistence(): Promise<void> {
    let prev: Promise<void> | null = null;
    while (prev !== this.mutationQueue) {
      prev = this.mutationQueue;
      await prev;
    }
  }

  private onCausalEdgeUpserted(edge: CausalComposeEdgeView): void {
    if (!this.enc) return;
    void this.enqueueMutation(async (gen) => {
      await this.load(gen);
      this.assertGeneration(gen);
      const db = this.requireDb();
      const latest = this.causalGraph.getEdgeById(edge.edgeId) ?? edge;
      db.prepare(
        `INSERT INTO causal_compose_edges (
           edge_id, action_key, effect_key, provenance, source_event_id,
           observation_count, success_count, failure_count, confidence,
           avg_latency_ms, last_observed_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(edge_id) DO UPDATE SET
           provenance = excluded.provenance,
           source_event_id = excluded.source_event_id,
           observation_count = excluded.observation_count,
           success_count = excluded.success_count,
           failure_count = excluded.failure_count,
           confidence = excluded.confidence,
           avg_latency_ms = excluded.avg_latency_ms,
           last_observed_at_ms = excluded.last_observed_at_ms`,
      ).run(
        latest.edgeId,
        latest.actionKey,
        latest.effectKey,
        latest.provenance,
        latest.sourceEventId,
        latest.observationCount,
        latest.successCount,
        latest.failureCount,
        latest.confidence,
        latest.avgLatencyMs,
        latest.lastObservedAtMs,
      );
      await this.persistNow(gen);
    }).catch(() => undefined);
  }

  private onCmiDecisionObserved(decision: CmiCandidateDecision, timestampMs: number): void {
    // Only persist selectively-triggered or rejected CMI events so idle / clean fast-path queries
    // never force unnecessary disk writes.
    if (!this.enc || (!decision.selectiveTriggered && decision.accepted)) return;
    void this.enqueueMutation(async (gen) => {
      await this.load(gen);
      this.assertGeneration(gen);
      const db = this.requireDb();
      db.prepare(
        `INSERT INTO cmi_audit_events (
           event_id, candidate_id, provenance_tag, accepted, selective_triggered,
           rejection_code, stability_score, latency_ms, reason, timestamp_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `cmi-${randomUUID().slice(0, 12)}`,
        decision.candidateId.slice(0, 96),
        decision.provenanceTag,
        decision.accepted ? 1 : 0,
        decision.selectiveTriggered ? 1 : 0,
        decision.rejectionCode,
        decision.stabilityScore,
        decision.latencyMs,
        decision.reason.slice(0, 240),
        timestampMs,
      );
      await this.persistNow(gen);
    }).catch(() => undefined);
  }

  // ── Shared-Ground Ledger CRUD (editable=true, deletable=true, sourceEventId) ──

  async upsertEntry(req: SharedGroundUpsertRequest): Promise<SharedGroundEntryView> {
    if (!VALID_CATEGORIES.has(req.category)) {
      throw new CausalGroundError(
        "INVALID_SHARED_GROUND_INPUT",
        `Invalid Shared-Ground category "${String(req.category)}".`,
      );
    }
    const key = req.key.trim().slice(0, 140);
    const summary = req.summary.trim().slice(0, 500);
    const sourceEventId = req.sourceEventId.trim().slice(0, 120);
    if (!key || !summary || !sourceEventId) {
      throw new CausalGroundError(
        "INVALID_SHARED_GROUND_INPUT",
        "Shared-Ground rows require non-empty key, summary, and sourceEventId.",
      );
    }
    assertNoCovertProfiling(key, summary);

    return this.enqueueMutation(async (gen) => {
      await this.load(gen);
      this.assertGeneration(gen);
      const db = this.requireDb();
      const nowMs = this.now();
      const id = req.id?.trim().slice(0, 80) || `sg-${randomUUID().slice(0, 12)}`;
      const existing = db
        .prepare("SELECT * FROM shared_ground_entries WHERE id = ?")
        .get(id) as unknown as SharedGroundRow | undefined;
      const seenByUser =
        req.seenByUser !== undefined
          ? req.seenByUser
          : req.category === "user_seen_artifacts";

      if (existing) {
        db.prepare(
          `UPDATE shared_ground_entries
           SET category = ?, entry_key = ?, summary = ?, source_event_id = ?, seen_by_user = ?, updated_at_ms = ?
           WHERE id = ?`,
        ).run(req.category, key, summary, sourceEventId, seenByUser ? 1 : 0, nowMs, id);
      } else {
        db.prepare(
          `INSERT INTO shared_ground_entries (
             id, category, entry_key, summary, editable, deletable,
             source_event_id, seen_by_user, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?)`,
        ).run(id, req.category, key, summary, sourceEventId, seenByUser ? 1 : 0, nowMs, nowMs);
      }

      const saved = db
        .prepare("SELECT * FROM shared_ground_entries WHERE id = ?")
        .get(id) as unknown as SharedGroundRow;
      const entry = rowToEntry(saved);
      this.inMemoryEntries.set(entry.id, entry);
      await this.persistNow(gen);
      return entry;
    });
  }

  async editEntry(req: SharedGroundEditRequest): Promise<SharedGroundEntryView> {
    const id = req.id.trim().slice(0, 80);
    const summary = req.summary.trim().slice(0, 500);
    if (!id || !summary) {
      throw new CausalGroundError(
        "INVALID_SHARED_GROUND_INPUT",
        "Editing a Shared-Ground row requires id and non-empty summary.",
      );
    }
    return this.enqueueMutation(async (gen) => {
      await this.load(gen);
      this.assertGeneration(gen);
      const db = this.requireDb();
      const existing = db
        .prepare("SELECT * FROM shared_ground_entries WHERE id = ?")
        .get(id) as unknown as SharedGroundRow | undefined;
      if (!existing) {
        throw new CausalGroundError(
          "SHARED_GROUND_ENTRY_NOT_FOUND",
          `Shared-Ground entry "${id}" was not found.`,
        );
      }
      const nextKey = req.key !== undefined ? req.key.trim().slice(0, 140) || existing.entry_key : existing.entry_key;
      assertNoCovertProfiling(nextKey, summary);
      const nextSeen = req.seenByUser !== undefined ? (req.seenByUser ? 1 : 0) : existing.seen_by_user;
      const nowMs = this.now();

      db.prepare(
        `UPDATE shared_ground_entries
         SET entry_key = ?, summary = ?, seen_by_user = ?, updated_at_ms = ?
         WHERE id = ?`,
      ).run(nextKey, summary, nextSeen, nowMs, id);

      const saved = db
        .prepare("SELECT * FROM shared_ground_entries WHERE id = ?")
        .get(id) as unknown as SharedGroundRow;
      const entry = rowToEntry(saved);
      this.inMemoryEntries.set(entry.id, entry);
      await this.persistNow(gen);
      return entry;
    });
  }

  async deleteEntry(id: string): Promise<boolean> {
    const cleanId = id.trim().slice(0, 80);
    if (!cleanId) return false;
    return this.enqueueMutation(async (gen) => {
      await this.load(gen);
      this.assertGeneration(gen);
      const db = this.requireDb();
      const res = db.prepare("DELETE FROM shared_ground_entries WHERE id = ?").run(cleanId);
      const deleted = Number(res.changes ?? 0) > 0;
      this.inMemoryEntries.delete(cleanId);
      if (deleted) {
        await this.persistNow(gen);
      }
      return deleted;
    });
  }

  async markFindingsSeen(ids: readonly string[]): Promise<number> {
    const cleanIds = ids.map((i) => i.trim()).filter(Boolean);
    if (cleanIds.length === 0) return 0;
    return this.enqueueMutation(async (gen) => {
      await this.load(gen);
      this.assertGeneration(gen);
      const db = this.requireDb();
      const nowMs = this.now();
      let updated = 0;
      const stmt = db.prepare(
        "UPDATE shared_ground_entries SET seen_by_user = 1, updated_at_ms = ? WHERE id = ?",
      );
      for (const id of cleanIds) {
        const res = stmt.run(nowMs, id);
        if (Number(res.changes ?? 0) > 0) {
          updated += 1;
          const cur = this.inMemoryEntries.get(id);
          if (cur) {
            this.inMemoryEntries.set(id, { ...cur, seenByUser: true, updatedAtMs: nowMs });
          }
        }
      }
      if (updated > 0) await this.persistNow(gen);
      return updated;
    });
  }

  listEntriesSync(category?: SharedGroundCategory): readonly SharedGroundEntryView[] {
    const all = [...this.inMemoryEntries.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return category ? all.filter((e) => e.category === category) : all;
  }

  async listEntries(category?: SharedGroundCategory): Promise<readonly SharedGroundEntryView[]> {
    await this.flushPersistence();
    await this.hydrateIfPersisted();
    return this.listEntriesSync(category);
  }

  // ── Local-Only Adaptive Agency Telemetry (`0` Outbound Bytes) ──

  async recordAgencyOutcome(req: AgencyOutcomeRecordRequest): Promise<AgencyTelemetryView> {
    const mode = normalizeAgencyMode(req.mode ?? this.getAgencyModeFn());
    const nowMs = this.now();
    const rec: AgencyInteractionRecord = {
      mode,
      delegated: req.delegated === true,
      unaidedAttempt: req.unaidedAttempt === true,
      unaidedVerified: req.unaidedAttempt === true && req.unaidedVerified === true,
      timestampMs: nowMs,
    };

    if (!this.enc) {
      this.agencyEvents.push(rec);
      if (this.agencyEvents.length > 500) this.agencyEvents.shift();
      return this.getAgencyTelemetrySync(mode);
    }

    return this.enqueueMutation(async (gen) => {
      await this.load(gen);
      this.assertGeneration(gen);
      this.agencyEvents.push(rec);
      if (this.agencyEvents.length > 500) this.agencyEvents.shift();
      const db = this.requireDb();
      db.prepare(
        `INSERT INTO agency_telemetry_events (
           event_id, mode, delegated, unaided_attempt, unaided_verified, timestamp_ms
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        `ag-${randomUUID().slice(0, 12)}`,
        rec.mode,
        rec.delegated ? 1 : 0,
        rec.unaidedAttempt ? 1 : 0,
        rec.unaidedVerified ? 1 : 0,
        rec.timestampMs,
      );
      await this.persistNow(gen);
      return this.getAgencyTelemetrySync(mode);
    });
  }

  getAgencyTelemetrySync(modeOverride?: AgencyMode): AgencyTelemetryView {
    const activeMode = normalizeAgencyMode(modeOverride ?? this.getAgencyModeFn());
    return buildAgencyTelemetryView(activeMode, this.agencyEvents);
  }

  buildAgencyPromptDirectiveSync(modeOverride?: AgencyMode, userRef = "Captain"): string {
    const telemetry = this.getAgencyTelemetrySync(modeOverride);
    return buildAgencyModeSystemPromptSection(
      telemetry.agencyMode,
      telemetry.scaffoldingLevel,
      userRef,
    );
  }

  /**
   * Formats a concise local-only `[shared ground]` delta for `Brain` prompt assembly.
   * Returns `null` when empty so the default Astra Navi prompt stays 100% byte-identical!
   */
  formatSharedGroundDeltaForTurn(options: {
    readonly maxUnseen?: number;
    readonly maxConstraints?: number;
    readonly maxGoals?: number;
    readonly maxSeen?: number;
  } = {}): string | null {
    const entries = this.listEntriesSync();
    const unseen = entries
      .filter((e) => e.category === "unseen_agent_findings" && !e.seenByUser)
      .slice(0, options.maxUnseen ?? 4);
    const constraints = entries
      .filter((e) => e.category === "declared_constraints")
      .slice(0, options.maxConstraints ?? 4);
    const goals = entries
      .filter((e) => e.category === "active_goals")
      .slice(0, options.maxGoals ?? 3);

    if (unseen.length === 0 && constraints.length === 0 && goals.length === 0) {
      return null;
    }

    const seen = entries
      .filter((e) => e.category === "user_seen_artifacts")
      .slice(0, options.maxSeen ?? 4);

    const lines: string[] = [
      `${SHARED_GROUND_MARK} (transparent local collaboration ledger; inspectable & editable by user — never assume user saw unseen findings)`,
    ];
    if (unseen.length > 0) {
      lines.push(
        `Unseen agent findings (brief user concisely on what changed while away): ${unseen
          .map((e) => `[${e.key}] ${e.summary}`)
          .join(" ; ")}`,
      );
    }
    if (constraints.length > 0) {
      lines.push(
        `Declared constraints: ${constraints.map((e) => `[${e.key}] ${e.summary}`).join(" ; ")}`,
      );
    }
    if (goals.length > 0) {
      lines.push(`Active goals: ${goals.map((e) => `[${e.key}] ${e.summary}`).join(" ; ")}`);
    }
    if (seen.length > 0) {
      lines.push(
        `User-seen artifacts (already reviewed; avoid redundant questions): ${seen
          .map((e) => e.key)
          .join(", ")}`,
      );
    }
    return lines.join("\n");
  }

  // ── 7-Surface Cryptographic Erasure Support ──

  async purgeForErasureCascade(options: {
    readonly targetIds?: readonly string[];
    readonly matchTokens?: readonly string[];
    readonly wipeAll?: boolean;
  } = {}): Promise<CausalGroundErasureReport> {
    return this.enqueueMutation(async (gen) => {
      const hasFile = existsSync(this.sealedFilePath);
      if (
        !this.db &&
        !hasFile &&
        this.inMemoryEntries.size === 0 &&
        this.agencyEvents.length === 0 &&
        this.causalGraph.listEdges(1).length === 0 &&
        this.cmiGate.getTelemetry().totalEvaluated === 0
      ) {
        return {
          executed: true,
          purgedSharedGroundRows: 0,
          purgedCausalEdges: 0,
          purgedCmiEvents: 0,
          purgedAgencyEvents: 0,
          vacuumed: false,
          resealed: false,
          residualRows: 0,
        };
      }

      await this.load(gen);
      this.assertGeneration(gen);
      const db = this.requireDb();
      const targetIdSet = new Set((options.targetIds ?? []).map((id) => id.trim()).filter(Boolean));
      const tokens = (options.matchTokens ?? [])
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2);
      const wipeAll = options.wipeAll === true;

      let purgedSharedGroundRows = 0;
      let purgedCausalEdges = 0;
      let purgedCmiEvents = 0;
      let purgedAgencyEvents = 0;

      if (wipeAll) {
        purgedSharedGroundRows = Number(
          db.prepare("DELETE FROM shared_ground_entries").run().changes ?? 0,
        );
        purgedCausalEdges = Number(
          db.prepare("DELETE FROM causal_compose_edges").run().changes ?? 0,
        );
        purgedCmiEvents = Number(db.prepare("DELETE FROM cmi_audit_events").run().changes ?? 0);
        purgedAgencyEvents = Number(
          db.prepare("DELETE FROM agency_telemetry_events").run().changes ?? 0,
        );
      } else {
        const matchesAny = (haystack: string, id: string): boolean => {
          if (targetIdSet.has(id)) return true;
          const low = haystack.toLowerCase();
          return tokens.some((tok) => low.includes(tok));
        };

        const sgRows = db
          .prepare("SELECT id, entry_key, summary, source_event_id FROM shared_ground_entries")
          .all() as { id: string; entry_key: string; summary: string; source_event_id: string }[];
        const delSg = db.prepare("DELETE FROM shared_ground_entries WHERE id = ?");
        for (const r of sgRows) {
          if (matchesAny(`${r.entry_key} ${r.summary} ${r.source_event_id}`, r.id)) {
            purgedSharedGroundRows += Number(delSg.run(r.id).changes ?? 0);
          }
        }

        const edgeRows = db
          .prepare("SELECT edge_id, action_key, effect_key, source_event_id FROM causal_compose_edges")
          .all() as { edge_id: string; action_key: string; effect_key: string; source_event_id: string }[];
        const delEdge = db.prepare("DELETE FROM causal_compose_edges WHERE edge_id = ?");
        for (const r of edgeRows) {
          if (matchesAny(`${r.action_key} ${r.effect_key} ${r.source_event_id}`, r.edge_id)) {
            purgedCausalEdges += Number(delEdge.run(r.edge_id).changes ?? 0);
          }
        }

        const cmiRows = db
          .prepare("SELECT event_id, candidate_id, reason FROM cmi_audit_events")
          .all() as { event_id: string; candidate_id: string; reason: string }[];
        const delCmi = db.prepare("DELETE FROM cmi_audit_events WHERE event_id = ?");
        for (const r of cmiRows) {
          if (matchesAny(`${r.candidate_id} ${r.reason}`, r.candidate_id) || targetIdSet.has(r.event_id)) {
            purgedCmiEvents += Number(delCmi.run(r.event_id).changes ?? 0);
          }
        }
      }

      db.exec("PRAGMA secure_delete = ON;");
      db.exec("VACUUM;");
      this.hydrateInMemoryCaches(db, { replaceAll: true });
      await this.persistNow(gen);

      const residualRows = Number(
        (
          db
            .prepare(
              `SELECT (
                (SELECT COUNT(*) FROM shared_ground_entries) +
                (SELECT COUNT(*) FROM causal_compose_edges) +
                (SELECT COUNT(*) FROM cmi_audit_events) +
                (SELECT COUNT(*) FROM agency_telemetry_events)
              ) AS n`,
            )
            .get() as { n: number }
        )?.n ?? 0,
      );

      return {
        executed: true,
        purgedSharedGroundRows,
        purgedCausalEdges,
        purgedCmiEvents,
        purgedAgencyEvents,
        vacuumed: true,
        resealed: true,
        residualRows,
      };
    });
  }

  async inspectTextForAudit(): Promise<string> {
    await this.flushPersistence();
    await this.hydrateIfPersisted();
    const parts: string[] = [];
    for (const e of this.inMemoryEntries.values()) {
      parts.push(e.id, e.key, e.summary, e.sourceEventId);
    }
    for (const edge of this.causalGraph.listEdges(256)) {
      parts.push(edge.actionKey, edge.effectKey, edge.sourceEventId);
    }
    return parts.join("\n");
  }

  async getSnapshot(options: { readonly locked?: boolean } = {}): Promise<CausalGroundSnapshotView> {
    const locked = options.locked === true;
    const persisted = existsSync(this.sealedFilePath);
    let sealedBytes = 0;
    if (persisted) {
      try {
        sealedBytes = statSync(this.sealedFilePath).size;
      } catch {
        sealedBytes = 0;
      }
    }
    const mode = normalizeAgencyMode(this.getAgencyModeFn());
    if (locked) {
      return {
        vaultLocked: true,
        agency: {
          agencyMode: mode,
          scaffoldingLevel:
            mode === "delegate"
              ? "autonomous_delegate"
              : mode === "socratic_mentor"
                ? "high_guidance"
                : "balanced_copilot",
          hasSamples: false,
          totalInteractions: 0,
          delegatedCount: 0,
          unaidedAttemptCount: 0,
          unaidedSuccessCount: 0,
          cognitiveOffloadingRatio: null,
          unaidedAccuracy: null,
          scaffoldingFaded: false,
          outboundTelemetryBytes: 0,
          lastUpdatedAtMs: null,
        },
        cmi: {
          hasSamples: false,
          totalEvaluated: 0,
          selectiveTriggeredCount: 0,
          acceptedCount: 0,
          rejectedPoisonCount: 0,
          rejectedContradictionCount: 0,
          rejectedStaleCount: 0,
          rejectedInstabilityCount: 0,
          p50Ms: null,
          p95Ms: null,
          maxMs: null,
          recentRejections: [],
        },
        causalCompose: {
          edgeCount: 0,
          totalObservations: 0,
          edges: [],
        },
        sharedGround: {
          entryCount: 0,
          unseenFindingCount: 0,
          entries: [],
        },
        storage: {
          sealedFile: CAUSAL_GROUND_SEALED_FILE,
          persisted,
          sealedBytes,
          sharedGroundCount: 0,
          causalEdgeCount: 0,
          cmiAuditCount: 0,
          agencyEventCount: 0,
        },
        lastSelfTestSummary: null,
        lastUpdatedAtMs: this.now(),
      };
    }

    await this.flushPersistence();
    await this.hydrateIfPersisted();
    const entries = this.listEntriesSync();
    const edges = this.causalGraph.listEdges(64);
    const cmi = this.cmiGate.getTelemetry();
    const agency = this.getAgencyTelemetrySync(mode);
    const unseenFindingCount = entries.filter(
      (e) => e.category === "unseen_agent_findings" && !e.seenByUser,
    ).length;

    return {
      vaultLocked: false,
      agency,
      cmi,
      causalCompose: {
        edgeCount: edges.length,
        totalObservations: this.causalGraph.totalObservations(),
        edges,
      },
      sharedGround: {
        entryCount: entries.length,
        unseenFindingCount,
        entries,
      },
      storage: {
        sealedFile: CAUSAL_GROUND_SEALED_FILE,
        persisted: existsSync(this.sealedFilePath),
        sealedBytes: existsSync(this.sealedFilePath)
          ? (() => {
              try {
                return statSync(this.sealedFilePath).size;
              } catch {
                return 0;
              }
            })()
          : 0,
        sharedGroundCount: entries.length,
        causalEdgeCount: edges.length,
        cmiAuditCount: cmi.totalEvaluated,
        agencyEventCount: agency.totalInteractions,
      },
      lastSelfTestSummary: this.lastSelfTestSummary,
      lastUpdatedAtMs: this.now(),
    };
  }
}
