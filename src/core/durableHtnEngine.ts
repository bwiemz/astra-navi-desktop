import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DurableDagNodeState,
  DurableHtnApprovalPreview,
  DurableHtnMissionView,
  DurableHtnNodeView,
  DurableHtnStorageView,
  DurableMissionState,
} from "../shared/v83DurableHtnIpc.ts";
import {
  cannotDoReason,
  isSupportingStep,
  nothingToDoReason,
  leavesPartsUndone,
  limitsOf,
  partsNotDone,
  planStepEdits,
  prepareStepApproval,
} from "./durableHtnApproval.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { isAlreadyApplied, isApprovedPlan, openMissionFiles, type ApprovedChange, type MissionFiles } from "./missionEditPlan.ts";
import { nameOnAnotherMachineSync } from "./pathIdentity.ts";
import { IMMUTABLE_SPEC_BLOCK_REASON, isImmutableFormalSpecPath } from "./tapProofTickets.ts";
import {
  checkCommandAgainstConstraints,
  checkDeleteAgainstConstraints,
  checkFileMutationAgainstConstraints,
  checkNetworkAgainstConstraints,
  decomposeNaturalLanguageGoal,
  extractMissionConstraints,
  fileRulesOpenForStep,
  lineRulesKeptByStep,
  rulesOpenForCommand,
  type GoalDecompositionPlan,
  type MissionNegativeConstraints,
} from "./goalMissionDecomposer.ts";
import type { VerifiedToolReceipt } from "./runtimeTruth.ts";
import {
  buildMissionVerifiedToolReceipt,
  verifySurfaceActionClaimsSync,
} from "./unifiedActionVerification.ts";
import type { TapProofTicketGate } from "./vharnessKernel.ts";
import type { CausalComposeGraph } from "./causalComposeGraph.ts";
import type { SharedGroundLedger } from "./sharedGroundLedger.ts";
import {
  ALL_LEAF_WORKER_CAPABILITIES,
  assertPathWithinMissionEnvelope,
  checkMissionEnvelopeBudgets,
  checkPathWithinMissionEnvelope,
  generateMissionEnvelopeKeyPair,
  MAX_DURABLE_MISSION_DURATION_MS,
  MAX_ENVELOPE_RETRIES_PER_NODE,
  MAX_LEAF_NODE_DURATION_MS,
  MissionEnvelopeError,
  resolveRealPathWithMissingTail,
  signMissionEnvelope,
  verifyEnvelopeForLeafDispatch,
  verifyMissionEnvelope,
  type CreateMissionEnvelopeInput,
  type LeafWorkerCapability,
  type MissionEnvelopeKeyPair,
  type SignedMissionEnvelope,
} from "./missionEnvelope.ts";

/**
 * Roadmap v8 Phase `v8.3` Track 1 — SQLite-WAL Multi-Hour Durable HTN DAG Engine
 * (`src/core/durableHtnEngine.ts`).
 *
 * Zero external daemon. Persists every 2–8h mission as an explicit Hierarchical Task Network
 * DAG in `node:sqlite` (`missions`, `dag_nodes`, `node_checkpoints`, `idempotency_keys`,
 * `side_effect_ledger`, `envelope_keys`), sealed atomically via `EncryptedStore` into
 * `durable-htn-missions.enc` (`0` plaintext bytes, `0` cold-boot writes, `Buffer.fill(0)`
 * zeroization, 1-bit tamper rejected).
 */

export const DURABLE_HTN_SEALED_FILE = "durable-htn-missions.enc" as const;
export const LOOP_BREAKER_THRESHOLD = 3 as const;
export const MAX_BOUNDED_REPLANS = 2 as const;

export type DurableHtnErrorCode =
  | "DURABLE_HTN_LOCKED"
  | "DURABLE_HTN_STORE_TAMPERED"
  | "MISSION_NOT_FOUND"
  | "NODE_NOT_FOUND"
  | "INVALID_MISSION_STATE"
  | "ENVELOPE_SIGNATURE_INVALID"
  | "ENVELOPE_KEY_MISMATCH"
  | "ENVELOPE_WRITE_OUT_OF_BOUNDS"
  | "ENVELOPE_CAPABILITY_DENIED"
  | "ENVELOPE_USER_APPROVAL_REQUIRED"
  | "TAP_PROOF_TICKET_DENIED"
  | "CONSTRAINT_VIOLATION";

export class DurableHtnError extends Error {
  readonly code: DurableHtnErrorCode;
  constructor(code: DurableHtnErrorCode, message: string) {
    super(message);
    this.name = "DurableHtnError";
    this.code = code;
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS envelope_keys (id TEXT PRIMARY KEY, public_key_spki_b64 TEXT NOT NULL, private_key_pkcs8_b64 TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS missions (mission_id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, state TEXT NOT NULL, envelope_json TEXT NOT NULL, envelope_pubkey_b64 TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, elapsed_virtual_ms INTEGER NOT NULL DEFAULT 0, tokens_used INTEGER NOT NULL DEFAULT 0, lan_calls_used INTEGER NOT NULL DEFAULT 0, replan_count INTEGER NOT NULL DEFAULT 0, halt_reason TEXT, violation_detail TEXT);
CREATE TABLE IF NOT EXISTS dag_nodes (mission_id TEXT NOT NULL, node_id TEXT NOT NULL, seq INTEGER NOT NULL, title TEXT NOT NULL, capability TEXT NOT NULL, depends_on_json TEXT NOT NULL, estimated_duration_ms INTEGER NOT NULL, state TEXT NOT NULL, retries INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL, irreversible_gate INTEGER NOT NULL DEFAULT 0, approval_status TEXT NOT NULL DEFAULT 'none', approval_reason TEXT, approval_preview_json TEXT, scoped_inputs_json TEXT NOT NULL, last_error_hash TEXT, last_output_summary TEXT, started_at_ms INTEGER, finished_at_ms INTEGER, PRIMARY KEY (mission_id, node_id));
CREATE TABLE IF NOT EXISTS node_checkpoints (checkpoint_id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, node_id TEXT NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL, action_hash TEXT, error_hash TEXT, workspace_fingerprint TEXT NOT NULL, summary TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency_keys (idempotency_key TEXT PRIMARY KEY, mission_id TEXT NOT NULL, node_id TEXT NOT NULL, effect_kind TEXT NOT NULL, target TEXT NOT NULL, payload_sha256 TEXT NOT NULL, state TEXT NOT NULL, result_json TEXT, committed_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS side_effect_ledger (ledger_id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, node_id TEXT NOT NULL, idempotency_key TEXT, effect_kind TEXT NOT NULL, target TEXT NOT NULL, reversible INTEGER NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mutation_expectations (mission_id TEXT NOT NULL, node_id TEXT NOT NULL, relative_path TEXT NOT NULL, resolved_path TEXT NOT NULL, before_sha256 TEXT, after_sha256 TEXT NOT NULL, edit_spec_json TEXT NOT NULL, changed_lines_json TEXT NOT NULL, required_substrings_json TEXT NOT NULL, forbidden_substrings_json TEXT NOT NULL, unified_diff TEXT NOT NULL, recorded_at_ms INTEGER NOT NULL, PRIMARY KEY (mission_id, node_id, relative_path));
`;

export interface MutationExpectationRecord {
  readonly missionId: string;
  readonly nodeId: string;
  readonly relativePath: string;
  readonly resolvedPath: string;
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
  readonly editSpec: Record<string, unknown>;
  readonly changedLineNumbers: readonly number[];
  readonly requiredSubstrings: readonly string[];
  readonly forbiddenSubstrings: readonly string[];
  readonly unifiedDiff: string;
  readonly recordedAtMs: number;
}

export interface HtnLeafNodeSpec {
  readonly nodeId: string;
  readonly title: string;
  readonly capability: LeafWorkerCapability;
  readonly dependsOn?: readonly string[];
  readonly estimatedDurationMs: number;
  readonly irreversibleGate?: boolean;
  readonly scopedInputs?: Readonly<Record<string, unknown>>;
}

export interface CreateDurableMissionOptions {
  readonly missionId?: string;
  readonly title: string;
  readonly goal: string;
  readonly approvedByUser: boolean;
  readonly maxDurationMs: number;
  readonly maxTokens: number;
  readonly maxLanCalls: number;
  readonly maxRetriesPerNode: number;
  readonly allowedWriteRoots: readonly string[];
  readonly allowedWorkerCapabilities?: readonly LeafWorkerCapability[];
  readonly nodes?: readonly HtnLeafNodeSpec[];
  readonly includeIrreversibleSubmitGate?: boolean;
}

export interface NonIdempotentEffectRequest<T = unknown> {
  readonly idempotencyKey: string;
  readonly effectKind: string;
  readonly target: string;
  readonly payload?: unknown;
  readonly reversible?: boolean;
  readonly execute: () => Promise<T> | T;
  readonly onAfterCommitBeforeAck?: () => Promise<void> | void;
}

export interface NonIdempotentEffectResult<T = unknown> {
  readonly replayedFromLedger: boolean;
  readonly idempotencyKey: string;
  readonly result: T;
}

/** Fresh-context input for capability-attenuated leaf workers (zero accumulated raw transcript). */
export interface LeafWorkerContext {
  readonly missionId: string;
  readonly nodeId: string;
  readonly nodeTitle: string;
  readonly capability: LeafWorkerCapability;
  readonly attempt: number;
  readonly allowedWriteRoots: readonly string[];
  readonly scopedInputs: Readonly<Record<string, unknown>>;
  readonly groundTruthWorkspaceFingerprint: string;
  /** Full Ed25519-signed mission goal used for execution-time negative-constraint enforcement. */
  readonly missionGoal?: string;
  /** The exact file changes the person approved. A step with these may write nothing else. */
  readonly approvedChanges?: readonly ApprovedChange[];
  /** Checks envelope path containment for read-only inspection (e.g. `ui_verify` `stat()`). */
  assertPathWithinEnvelope(targetPath: string): string;
  assertWriteWithinEnvelope(targetPath: string, opKind?: "write" | "edit" | "append" | "delete"): string;
  /** Fails closed with `CONSTRAINT_VIOLATION` if `command` violates signed mission constraints. */
  assertCommandAllowed(command: string): void;
  executeNonIdempotentEffect<T = unknown>(req: NonIdempotentEffectRequest<T>): Promise<NonIdempotentEffectResult<T>>;
  /** Persists post-mutation SHA-256 & expected-diff contract for content-aware verification. */
  recordMutationExpectation(rec: Omit<MutationExpectationRecord, "missionId" | "nodeId" | "recordedAtMs">): void;
  /** Reads recorded post-mutation expectations for content-aware verification. */
  getMutationExpectations(filter?: { nodeId?: string; relativePath?: string }): MutationExpectationRecord[];
}

/**
 * What a step needs instead of a plain success or another try:
 * - `not_possible`: trying again can't help; the mission ends and says why.
 * - `ask_again`: what was approved no longer fits the files.
 * - `wait_for_apply`: a staged change waits for the person; the step is looked at again later.
 * - `discarded`: the person threw the staged change away.
 * - `redo`: an earlier step has to be done again, with a new approval.
 */
export type LeafWorkerFollowUp =
  | { readonly kind: "not_possible" | "ask_again" | "wait_for_apply" | "discarded" }
  | { readonly kind: "redo"; readonly nodeId: string };

export interface LeafWorkerOutcome {
  readonly ok: boolean;
  /** Takes precedence over `ok`; `summary` then says why, in words for the person. */
  readonly followUp?: LeafWorkerFollowUp;
  /** True when the step was intentionally not executed (e.g. no concrete action supplied); recorded as `"skipped"`, never `"completed"`/`"done"`. */
  readonly skipped?: boolean;
  readonly summary: string;
  readonly actionSignature?: string;
  readonly errorMessage?: string;
  readonly durationVirtualMs?: number;
  readonly tokensUsed?: number;
  readonly lanCallsUsed?: number;
  readonly writtenPaths?: readonly string[];
  /** Real SHA-256-sealed execution receipts verified via `unifiedActionVerification.ts`. */
  readonly verifiedReceipts?: readonly VerifiedToolReceipt[];
}

export interface LeafWorkerExecutor {
  (ctx: LeafWorkerContext): Promise<LeafWorkerOutcome> | LeafWorkerOutcome;
  /** The exclusions the worker honours, so that a card never shows a file the worker would not open. */
  readonly getExclusionPolicy?: () => ExclusionPolicy | undefined;
}

export interface StepMissionResult {
  readonly missionId: string;
  readonly state: DurableMissionState;
  readonly executedNodeId: string | null;
  readonly outcome:
    | "node_completed"
    | "node_skipped"
    | "node_retry_scheduled"
    | "loop_breaker_replanned"
    | "loop_breaker_halted"
    | "awaiting_user_approval"
    | "paused_thermal_game_mode"
    | "halted_envelope_budget"
    | "envelope_violation_suspended"
    | "mission_completed"
    | "nothing_done"
    | "needs_clearer_goal"
    | "waiting_for_apply"
    | "aborted_user_rejected"
    | "no_ready_node";
  readonly message: string;
  readonly mission: DurableHtnMissionView;
}

export interface GroundTruthReconcileResult {
  readonly ok: boolean;
  readonly missionId: string;
  readonly state: DurableMissionState;
  readonly workspaceFingerprint: string;
  readonly checkedPaths: number;
  readonly violations: readonly string[];
}

export interface DurableHtnEngineOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly now?: () => number;
  readonly isGameModeOrThermalActive?: () => boolean;
  /** Optional Roadmap v9 Verus-verified vHarness TAP proof ticket gate for irreversible HTN steps. */
  readonly tapProofGate?: TapProofTicketGate | (() => TapProofTicketGate | null);
  /** Optional Phase v9.1 Track 2 CausalCompose & Shared-Ground ledger wired into mission planning & step observations. */
  readonly causalGround?: SharedGroundLedger | (() => SharedGroundLedger | null);
  /** When true, marks EVERY mutating file op or command node as requiring pre-execution user approval. */
  readonly requireApprovalForMutations?: boolean;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Goal-driven HTN decomposition breaking a natural-language objective into executable, verifiable `<= 15 min` leaf nodes. */
export function decomposeGoalToHtnDag(input: {
  readonly goal: string;
  readonly workspaceRoots?: readonly string[];
  readonly includeIrreversibleSubmitGate?: boolean;
  readonly causalGraph?: CausalComposeGraph | null;
}): HtnLeafNodeSpec[] {
  return decomposeNaturalLanguageGoal(input).nodes;
}

export { decomposeNaturalLanguageGoal, type GoalDecompositionPlan };

/** Follows up to 16 symlink hops (even dangling chains) and resolves canonical ancestors. */
function resolveSymlinkChainFailClosed(fullPath: string): { readonly resolved: string; readonly loopDetected: boolean } {
  // A link that leads away to another machine is told by its name, and never followed there.
  const away = nameOnAnotherMachineSync(dirname(fullPath)) === null ? nameOnAnotherMachineSync(fullPath) : null;
  if (away !== null) return { resolved: away, loopDetected: false };
  let cursor = fullPath;
  const seen = new Set<string>();
  for (let hop = 0; hop < 16; hop += 1) {
    if (seen.has(cursor)) return { resolved: cursor, loopDetected: true };
    seen.add(cursor);
    let lst;
    try {
      lst = lstatSync(cursor);
    } catch {
      return { resolved: resolveRealPathWithMissingTail(cursor), loopDetected: false };
    }
    if (!lst.isSymbolicLink()) {
      return { resolved: resolveRealPathWithMissingTail(cursor), loopDetected: false };
    }
    const rawTarget = readlinkSync(cursor).replace(/^\\\\\?\\/, "");
    cursor = resolve(cursor, "..", rawTarget);
  }
  return { resolved: cursor, loopDetected: true };
}

/** Deterministic ground-truth FS walk + sibling-prefix & chained-symlink escape detector. */
function inspectWorkspaceRoots(envelope: SignedMissionEnvelope): {
  readonly fingerprint: string;
  readonly checkedPaths: number;
  readonly symlinkViolations: string[];
} {
  const entries: string[] = [];
  const symlinkViolations: string[] = [];
  let checkedPaths = 0;

  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || checkedPaths >= 400 || !existsSync(dir)) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name === ".git" || name === "node_modules" || checkedPaths >= 400) continue;
      const full = join(dir, name);
      checkedPaths += 1;
      try {
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) {
          const { resolved, loopDetected } = resolveSymlinkChainFailClosed(full);
          entries.push(`L:${full}->${resolved}`);
          if (loopDetected) {
            symlinkViolations.push(`Symlink "${full}" forms a cycle or exceeds max hop depth.`);
          } else {
            const bounds = checkPathWithinMissionEnvelope(envelope, resolved);
            if (!bounds.allowed) {
              symlinkViolations.push(bounds.reason ?? `Symlink "${full}" escapes signed Mission Envelope -> "${resolved}"`);
            }
          }
        } else if (lst.isDirectory()) {
          entries.push(`D:${full}`);
          walk(full, depth + 1);
        } else {
          entries.push(`F:${full}:${lst.size}:${Math.trunc(lst.mtimeMs)}`);
        }
      } catch {
        entries.push(`?:${full}`);
      }
    }
  };
  for (const root of envelope.payload.allowedWriteRoots) walk(root, 0);
  return { fingerprint: sha256Hex(entries.join("\n")).slice(0, 24), checkedPaths, symlinkViolations };
}

interface MissionRow {
  mission_id: string;
  title: string;
  goal: string;
  state: DurableMissionState;
  envelope_json: string;
  envelope_pubkey_b64: string;
  created_at_ms: number;
  updated_at_ms: number;
  elapsed_virtual_ms: number;
  tokens_used: number;
  lan_calls_used: number;
  replan_count: number;
  halt_reason: string | null;
  violation_detail: string | null;
}

interface DagNodeRow {
  mission_id: string;
  node_id: string;
  seq: number;
  title: string;
  capability: LeafWorkerCapability;
  depends_on_json: string;
  estimated_duration_ms: number;
  state: DurableDagNodeState;
  retries: number;
  max_retries: number;
  irreversible_gate: number;
  approval_status: "none" | "pending" | "approved" | "rejected";
  approval_reason: string | null;
  approval_preview_json?: string | null;
  scoped_inputs_json: string;
  last_error_hash: string | null;
  last_output_summary: string | null;
  started_at_ms: number | null;
  finished_at_ms: number | null;
}

function ensureDagNodesPreviewColumn(db: DatabaseSync): void {
  try {
    db.exec("ALTER TABLE dag_nodes ADD COLUMN approval_preview_json TEXT;");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/duplicate column name/i.test(msg)) throw err;
  }
}

function parseApprovalPreviewJson(raw: string | null | undefined): DurableHtnApprovalPreview | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as DurableHtnApprovalPreview;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.targetPaths)) {
      return parsed;
    }
  } catch {
    // Ignore corrupt preview JSON cleanly.
  }
  return null;
}

const TERMINAL_STATES = new Set<DurableMissionState>([
  "COMPLETED",
  "NOTHING_DONE",
  "NEEDS_CLEARER_GOAL",
  "ENVELOPE_VIOLATION_SUSPENDED",
  "HALTED_ENVELOPE_BUDGET",
  "HALTED_LOOP_BREAKER",
  "ABORTED_USER_REJECTED",
]);

const CHANGED_SINCE_APPROVAL = "A file changed after you approved this step, so I ask again with the change as it would be now.";

const WRITE_EFFECT_KINDS = new Set([
  "file_write",
  "fs_write",
  "file_edit",
  "file_append",
  "cow_milestone",
]);

const DELETE_EFFECT_KINDS = new Set([
  "file_delete",
  "fs_delete",
  "file_remove",
]);

const COMMAND_EFFECT_KINDS = new Set([
  "command_exec",
  "shell_exec",
  "external_submit",
  "hybrid_command",
]);

const specOf = (n: DagNodeRow): HtnLeafNodeSpec => ({
  nodeId: n.node_id,
  title: n.title,
  capability: n.capability,
  estimatedDurationMs: n.estimated_duration_ms,
  irreversibleGate: n.irreversible_gate === 1,
  scopedInputs: inputsOf(n),
});
/** How a look through the workspace says that nothing matched. */
const FOUND_NOTHING_RE = /\(0 match\(es\)/;
const isSettled = (n: DagNodeRow): boolean => n.state === "completed" || n.state === "skipped" || n.state === "replan_replaced";
const inputsOf = (n: DagNodeRow): Record<string, unknown> => JSON.parse(n.scoped_inputs_json) as Record<string, unknown>;

function reconstructSpecCommand(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const cmd = typeof rec["command"] === "string" ? rec["command"].trim() : "";
  if (!cmd) return null;
  const args = Array.isArray(rec["args"])
    ? rec["args"].filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];
  return args.length > 0 ? `${cmd} ${args.join(" ")}` : cmd;
}

function isMutatingHtnNode(node: HtnLeafNodeSpec): boolean {
  // A step that can't be done changes nothing, so there is nothing to approve either.
  if (cannotDoReason(node.scopedInputs ?? {}) !== null) return false;
  if (node.irreversibleGate === true) return true;
  if (node.capability === "read_only_research" || node.capability === "ui_verify") return false;
  const inputs = node.scopedInputs ?? {};
  if (Array.isArray(inputs["edits"]) && inputs["edits"].length > 0) return true;
  if (typeof inputs["command"] === "string" && inputs["command"].trim()) return true;
  if (reconstructSpecCommand(inputs["commandSpec"])) return true;
  if (reconstructSpecCommand(inputs["testCommand"])) return true;
  if (typeof inputs["script"] === "string" && inputs["script"].trim()) return true;
  if (typeof inputs["artifactPath"] === "string" && inputs["artifactPath"].trim()) return true;
  if (inputs["missionStep"] && typeof inputs["missionStep"] === "object") return true;
  return false;
}

function inspectNodeConstraintViolation(
  node: {
    readonly nodeId: string;
    readonly capability: LeafWorkerCapability;
    readonly scopedInputs: Readonly<Record<string, unknown>>;
  },
  constraints: MissionNegativeConstraints,
  allowedRoot?: string,
): string | null {
  const inputs = node.scopedInputs;
  const edits = inputs["edits"];
  if (Array.isArray(edits)) {
    for (const item of edits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const rel =
        typeof rec["relativePath"] === "string"
          ? rec["relativePath"]
          : typeof rec["path"] === "string"
            ? rec["path"]
            : "";
      if (!rel.trim()) continue;
      const opRaw = typeof rec["op"] === "string" ? rec["op"] : "write";
      const opKind =
        opRaw === "delete" ? "delete" : opRaw === "append" ? "append" : opRaw === "write" ? "write" : "edit";
      const check = checkFileMutationAgainstConstraints(rel, opKind, constraints, allowedRoot);
      if (!check.allowed) {
        return check.reason ?? `Node "${node.nodeId}" violates mission constraint on "${rel}".`;
      }
    }
  }
  const artifactPath = inputs["artifactPath"];
  if (
    typeof artifactPath === "string" &&
    artifactPath.trim() &&
    node.capability !== "ui_verify" &&
    node.capability !== "read_only_research" &&
    inputs["phase"] !== "verify_artifact"
  ) {
    const check = checkFileMutationAgainstConstraints(artifactPath, "write", constraints, allowedRoot);
    if (!check.allowed) {
      return check.reason ?? `Node "${node.nodeId}" violates mission constraint on "${artifactPath}".`;
    }
  }
  const editIntent = inputs["editIntent"];
  if (editIntent && typeof editIntent === "object" && !Array.isArray(editIntent)) {
    const target = (editIntent as Record<string, unknown>)["targetPath"];
    if (typeof target === "string" && target.trim()) {
      const check = checkFileMutationAgainstConstraints(target, "edit", constraints, allowedRoot);
      if (!check.allowed) {
        return check.reason ?? `Node "${node.nodeId}" violates mission constraint on "${target}".`;
      }
    } else if (constraints.readOnly || constraints.forbidAllWrites) {
      return `Refused edit node "${node.nodeId}": mission goal prohibits file modifications.`;
    }
  }
  const directCmd = inputs["command"];
  if (typeof directCmd === "string" && directCmd.trim()) {
    const check = checkCommandAgainstConstraints(directCmd, constraints, allowedRoot);
    if (!check.allowed) {
      return check.reason ?? `Node "${node.nodeId}" violates command constraint.`;
    }
  }
  for (const key of ["commandSpec", "testCommand"] as const) {
    const specCmd = reconstructSpecCommand(inputs[key]);
    if (specCmd) {
      const check = checkCommandAgainstConstraints(specCmd, constraints, allowedRoot);
      if (!check.allowed) {
        return check.reason ?? `Node "${node.nodeId}" violates command constraint on ${key}.`;
      }
    }
  }
  const missionStep = inputs["missionStep"];
  if (missionStep && typeof missionStep === "object" && !Array.isArray(missionStep)) {
    const rec = missionStep as Record<string, unknown>;
    if (typeof rec["command"] === "string" && rec["command"].trim()) {
      const check = checkCommandAgainstConstraints(rec["command"], constraints, allowedRoot);
      if (!check.allowed) {
        return check.reason ?? `Node "${node.nodeId}" violates command constraint on missionStep.`;
      }
    }
  }
  const script = inputs["script"];
  if (typeof script === "string" && script.trim()) {
    const check = checkCommandAgainstConstraints(script, constraints, allowedRoot);
    if (!check.allowed) {
      return check.reason ?? `Node "${node.nodeId}" violates script/command constraint.`;
    }
  }
  if (inputs["phase"] === "web_search" || typeof inputs["stagingOrigin"] === "string") {
    const netTarget = String(inputs["stagingOrigin"] ?? inputs["webSearchQuery"] ?? "web_search");
    const check = checkNetworkAgainstConstraints(netTarget, constraints);
    if (!check.allowed) {
      return check.reason ?? `Node "${node.nodeId}" violates network constraint.`;
    }
  }
  return null;
}

export class DurableHtnEngine {
  readonly sealedFilePath: string;
  private enc: EncryptedStore | null;
  private readonly now: () => number;
  private readonly isGameModeOrThermalActive: () => boolean;
  private readonly requireApprovalForMutations: boolean;
  private tapProofGate: TapProofTicketGate | (() => TapProofTicketGate | null) | null;
  private causalGround: SharedGroundLedger | (() => SharedGroundLedger | null) | null;
  private db: DatabaseSync | null = null;
  private loaded = false;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: DurableHtnEngineOptions) {
    this.sealedFilePath = join(options.dataDir, DURABLE_HTN_SEALED_FILE);
    this.enc = options.encryptedStore ?? null;
    this.now = options.now ?? Date.now;
    this.isGameModeOrThermalActive = options.isGameModeOrThermalActive ?? (() => false);
    this.requireApprovalForMutations = options.requireApprovalForMutations === true;
    this.tapProofGate = options.tapProofGate ?? null;
    this.causalGround = options.causalGround ?? null;
  }

  setCausalGround(ledger: SharedGroundLedger | (() => SharedGroundLedger | null) | null): void {
    this.causalGround = ledger;
  }

  private resolveCausalGround(): SharedGroundLedger | null {
    return typeof this.causalGround === "function" ? this.causalGround() : this.causalGround;
  }

  setTapProofGate(gate: TapProofTicketGate | (() => TapProofTicketGate | null) | null): void {
    this.tapProofGate = gate;
  }

  private resolveTapProofGate(): TapProofTicketGate | null {
    return typeof this.tapProofGate === "function" ? this.tapProofGate() : this.tapProofGate;
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      this.releaseLockedCaches();
    }
  }

  releaseLockedCaches(): void {
    try {
      this.db?.close();
    } catch {
      // already closed
    }
    this.db = null;
    this.loaded = false;
  }

  private requireEnc(): EncryptedStore {
    if (!this.enc) throw new DurableHtnError("DURABLE_HTN_LOCKED", "Durable HTN mission store requires an unlocked EncryptedStore.");
    return this.enc;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new DurableHtnError("DURABLE_HTN_LOCKED", "Durable HTN SQLite store is not loaded.");
    return this.db;
  }

  private async readSealedDb(): Promise<DatabaseSync | null> {
    const enc = this.requireEnc();
    let plain: Buffer;
    try {
      plain = await enc.readEncrypted(DURABLE_HTN_SEALED_FILE);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new DurableHtnError("DURABLE_HTN_STORE_TAMPERED", `Refused ${DURABLE_HTN_SEALED_FILE}: authenticated decryption failed (tampered or wrong key).`);
    }
    try {
      const db = new DatabaseSync(":memory:");
      db.deserialize(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength));
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec(SCHEMA_SQL);
      ensureDagNodesPreviewColumn(db);
      return db;
    } finally {
      plain.fill(0);
    }
  }

  async load(): Promise<void> {
    if (this.db && this.loaded) return;
    const fromDisk = await this.readSealedDb();
    const db = fromDisk ?? new DatabaseSync(":memory:");
    if (!fromDisk) {
      db.exec("PRAGMA journal_mode = WAL;");
    }
    db.exec(SCHEMA_SQL);
    ensureDagNodesPreviewColumn(db);
    this.releaseLockedCaches();
    this.db = db;
    this.loaded = true;
  }

  private persist(): Promise<void> {
    const run = async (): Promise<void> => {
      const db = this.requireDb();
      const enc = this.requireEnc();
      const serialized = db.serialize();
      try {
        await enc.writeEncrypted(DURABLE_HTN_SEALED_FILE, Buffer.from(serialized.buffer, serialized.byteOffset, serialized.byteLength));
      } finally {
        serialized.fill(0);
      }
    };
    const next = this.persistQueue.then(run);
    this.persistQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private ensureEnvelopeKeyPair(): MissionEnvelopeKeyPair {
    const db = this.requireDb();
    const row = db.prepare("SELECT id, public_key_spki_b64, private_key_pkcs8_b64 FROM envelope_keys LIMIT 1").get() as
      | { id: string; public_key_spki_b64: string; private_key_pkcs8_b64: string }
      | undefined;
    if (row) return { keyId: row.id, publicKeySpkiBase64: row.public_key_spki_b64, privateKeyPkcs8Base64: row.private_key_pkcs8_b64 };
    const kp = generateMissionEnvelopeKeyPair();
    db.prepare("INSERT INTO envelope_keys (id, public_key_spki_b64, private_key_pkcs8_b64, created_at_ms) VALUES (?, ?, ?, ?)").run(
      kp.keyId,
      kp.publicKeySpkiBase64,
      kp.privateKeyPkcs8Base64,
      this.now(),
    );
    return kp;
  }

  private mapEnvelopeError(err: unknown): never {
    if (err instanceof MissionEnvelopeError) {
      const codeMap: Record<string, DurableHtnErrorCode> = {
        ENVELOPE_SIGNATURE_INVALID: "ENVELOPE_SIGNATURE_INVALID",
        ENVELOPE_KEY_MISMATCH: "ENVELOPE_KEY_MISMATCH",
        ENVELOPE_WRITE_OUT_OF_BOUNDS: "ENVELOPE_WRITE_OUT_OF_BOUNDS",
        ENVELOPE_CAPABILITY_DENIED: "ENVELOPE_CAPABILITY_DENIED",
        ENVELOPE_USER_APPROVAL_REQUIRED: "ENVELOPE_USER_APPROVAL_REQUIRED",
      };
      throw new DurableHtnError(codeMap[err.code] ?? "ENVELOPE_SIGNATURE_INVALID", err.message);
    }
    throw err;
  }

  async createMission(options: CreateDurableMissionOptions): Promise<DurableHtnMissionView> {
    await this.load();
    const db = this.requireDb();
    const keyPair = this.ensureEnvelopeKeyPair();
    const missionId = options.missionId?.trim() || `htn-${randomUUID().slice(0, 12)}`;
    const at = this.now();

    const envInput: CreateMissionEnvelopeInput = {
      missionId,
      title: options.title,
      goal: options.goal,
      approvedByUser: options.approvedByUser,
      approvedAtMs: at,
      maxDurationMs: Math.min(options.maxDurationMs, MAX_DURABLE_MISSION_DURATION_MS),
      maxTokens: options.maxTokens,
      maxLanCalls: options.maxLanCalls,
      maxRetriesPerNode: Math.min(options.maxRetriesPerNode, MAX_ENVELOPE_RETRIES_PER_NODE),
      allowedWriteRoots: options.allowedWriteRoots,
      thermalGameModeAutoPause: true,
      irreversibilitySuspendGates: true,
      allowedWorkerCapabilities: options.allowedWorkerCapabilities ?? ALL_LEAF_WORKER_CAPABILITIES,
    };

    let signed: SignedMissionEnvelope;
    try {
      signed = signMissionEnvelope(envInput, keyPair);
      verifyMissionEnvelope(signed, keyPair.publicKeySpkiBase64);
    } catch (err) {
      this.mapEnvelopeError(err);
    }

    const activeCg = this.resolveCausalGround();
    if (activeCg) {
      await activeCg.hydrateIfPersisted().catch(() => undefined);
    }
    const dagNodes = options.nodes && options.nodes.length > 0
      ? options.nodes
      : decomposeGoalToHtnDag({
          goal: options.goal,
          workspaceRoots: options.allowedWriteRoots,
          includeIrreversibleSubmitGate: options.includeIrreversibleSubmitGate,
          causalGraph: activeCg?.causalGraph ?? null,
        });

    const goalConstraints = extractMissionConstraints(signed.payload.goal);
    const hasExplicitNodes = Boolean(options.nodes && options.nodes.length > 0);
    for (const node of dagNodes) {
      if (node.estimatedDurationMs <= 0 || node.estimatedDurationMs > MAX_LEAF_NODE_DURATION_MS) {
        throw new DurableHtnError("INVALID_MISSION_STATE", `Leaf node "${node.nodeId}" duration (${node.estimatedDurationMs} ms) exceeds <= 15 min verifiable leaf cap.`);
      }
      try {
        verifyEnvelopeForLeafDispatch(signed, node.capability, keyPair.publicKeySpkiBase64);
      } catch (err) {
        this.mapEnvelopeError(err);
      }
      if (hasExplicitNodes) {
        const violation = inspectNodeConstraintViolation(
          {
            nodeId: node.nodeId,
            capability: node.capability,
            scopedInputs: node.scopedInputs ?? {},
          },
          goalConstraints,
          signed.payload.allowedWriteRoots[0],
        );
        if (violation) {
          throw new DurableHtnError("CONSTRAINT_VIOLATION", violation);
        }
      }
    }

    db.prepare(
      `INSERT INTO missions (mission_id, title, goal, state, envelope_json, envelope_pubkey_b64, created_at_ms, updated_at_ms, elapsed_virtual_ms, tokens_used, lan_calls_used, replan_count)
       VALUES (?, ?, ?, 'READY', ?, ?, ?, ?, 0, 0, 0, 0)`,
    ).run(missionId, signed.payload.title, signed.payload.goal, JSON.stringify(signed), keyPair.publicKeySpkiBase64, at, at);

    const insertNode = db.prepare(
      `INSERT INTO dag_nodes (mission_id, node_id, seq, title, capability, depends_on_json, estimated_duration_ms, state, retries, max_retries, irreversible_gate, approval_status, scoped_inputs_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, 'none', ?)`,
    );
    dagNodes.forEach((node, idx) => {
      const gate =
        (node.irreversibleGate === true && cannotDoReason(node.scopedInputs ?? {}) === null) ||
        (this.requireApprovalForMutations && isMutatingHtnNode(node));
      insertNode.run(missionId, node.nodeId, idx, node.title, node.capability, JSON.stringify(node.dependsOn ?? []), Math.trunc(node.estimatedDurationMs), signed.payload.maxRetriesPerNode, gate ? 1 : 0, JSON.stringify(node.scopedInputs ?? {}));
    });
    await this.persist();
    return this.buildMissionView(missionId);
  }

  private loadMissionRow(missionId: string): MissionRow {
    const row = this.requireDb().prepare("SELECT * FROM missions WHERE mission_id = ?").get(missionId) as MissionRow | undefined;
    if (!row) throw new DurableHtnError("MISSION_NOT_FOUND", `Durable mission "${missionId}" not found.`);
    return row;
  }

  private parseAndVerifyMissionEnvelope(row: MissionRow): SignedMissionEnvelope {
    try {
      const envelope = JSON.parse(row.envelope_json) as SignedMissionEnvelope;
      verifyMissionEnvelope(envelope, row.envelope_pubkey_b64);
      return envelope;
    } catch (err) {
      this.mapEnvelopeError(err);
    }
  }

  private loadNodes(missionId: string): DagNodeRow[] {
    return this.requireDb().prepare("SELECT * FROM dag_nodes WHERE mission_id = ? ORDER BY seq ASC").all(missionId) as unknown as DagNodeRow[];
  }

  async stepMission(missionId: string, workerExecutor: LeafWorkerExecutor): Promise<StepMissionResult> {
    await this.load();
    const db = this.requireDb();
    const row = this.loadMissionRow(missionId);
    const envelope = this.parseAndVerifyMissionEnvelope(row);

    if (TERMINAL_STATES.has(row.state)) {
      const outcome =
        row.state === "COMPLETED"
          ? "mission_completed"
          : row.state === "NOTHING_DONE"
            ? "nothing_done"
            : row.state === "NEEDS_CLEARER_GOAL"
              ? "needs_clearer_goal"
              : "no_ready_node";
      return { missionId, state: row.state, executedNodeId: null, outcome, message: `This mission has ended (${row.state}).${row.halt_reason ? ` ${row.halt_reason}` : ""}`, mission: this.buildMissionView(missionId) };
    }

    if (envelope.payload.thermalGameModeAutoPause && this.isGameModeOrThermalActive()) {
      db.prepare("UPDATE missions SET state = 'PAUSED_THERMAL_GAME_MODE', updated_at_ms = ? WHERE mission_id = ?").run(this.now(), missionId);
      await this.persist();
      return { missionId, state: "PAUSED_THERMAL_GAME_MODE", executedNodeId: null, outcome: "paused_thermal_game_mode", message: "Mission auto-paused due to active Game Mode or thermal throttle.", mission: this.buildMissionView(missionId) };
    }

    const budgetCheck = checkMissionEnvelopeBudgets(envelope, { elapsedDurationMs: row.elapsed_virtual_ms, tokensUsed: row.tokens_used, lanCallsUsed: row.lan_calls_used });
    if (!budgetCheck.ok) {
      db.prepare("UPDATE missions SET state = 'HALTED_ENVELOPE_BUDGET', halt_reason = ?, updated_at_ms = ? WHERE mission_id = ?").run(budgetCheck.reason, this.now(), missionId);
      await this.persist();
      return { missionId, state: "HALTED_ENVELOPE_BUDGET", executedNodeId: null, outcome: "halted_envelope_budget", message: budgetCheck.reason ?? "Mission envelope budget exceeded.", mission: this.buildMissionView(missionId) };
    }

    const nodes = this.loadNodes(missionId);
    const settledIds = new Set(nodes.filter(isSettled).map((n) => n.node_id));
    const nextNode = nodes.find((n) => {
      if (n.state !== "pending" && n.state !== "running" && n.state !== "awaiting_approval") return false;
      const deps = JSON.parse(n.depends_on_json) as string[];
      return deps.every((d) => settledIds.has(d));
    });

    if (!nextNode) {
      const finished = this.finishIfSettled(missionId, null);
      if (finished) {
        await this.persist();
        return finished;
      }
      return { missionId, state: row.state, executedNodeId: null, outcome: "no_ready_node", message: "No ready HTN leaf node available.", mission: this.buildMissionView(missionId) };
    }

    // Negative-constraint guard derived strictly from the Ed25519-signed envelope goal
    // (immune to prompt injection inside read files). Runs BEFORE approval prompt or execution.
    const missionConstraints = extractMissionConstraints(envelope.payload.goal);
    const parsedNodeScopedInputs = JSON.parse(nextNode.scoped_inputs_json) as Record<string, unknown>;
    const preExecViolation = inspectNodeConstraintViolation(
      {
        nodeId: nextNode.node_id,
        capability: nextNode.capability,
        scopedInputs: parsedNodeScopedInputs,
      },
      missionConstraints,
      envelope.payload.allowedWriteRoots[0],
    );
    const cannotDo = cannotDoReason(parsedNodeScopedInputs);
    const mayChange =
      cannotDo === null &&
      nothingToDoReason(parsedNodeScopedInputs) === null &&
      (nextNode.capability === "build_fix" || nextNode.capability === "CodeAct" || isMutatingHtnNode(specOf(nextNode)));
    if (mayChange || preExecViolation) {
      // Half a goal is not started: the part that can't be done is said before anything changes.
      for (const later of nodes) {
        const reason = isSettled(later) ? null : cannotDoReason(inputsOf(later));
        if (reason !== null) return this.endWithoutChange(missionId, later.node_id, "NEEDS_CLEARER_GOAL", reason);
      }
    }
    if (preExecViolation) {
      return this.suspendForConstraintViolation(missionId, nextNode.node_id, preExecViolation);
    }

    const files = this.openFiles(envelope, workerExecutor.getExclusionPolicy?.());
    const askForApproval = (extraNotes: readonly string[] = []): Promise<StepMissionResult> =>
      this.askForApproval(missionId, nextNode, { envelope, files, rules: missionConstraints.rawClauses, unchecked: missionConstraints.unparsedNegativeClauses, extraNotes });

    if (cannotDo !== null && nextNode.irreversible_gate === 1) {
      return this.endWithoutChange(missionId, nextNode.node_id, "NEEDS_CLEARER_GOAL", cannotDo);
    }
    if (mayChange) {
      const command = parsedNodeScopedInputs["command"] ?? reconstructSpecCommand(parsedNodeScopedInputs["commandSpec"]);
      const mustAsk =
        missionConstraints.unparsedNegativeClauses.length > 0 ||
        (typeof command === "string" && rulesOpenForCommand(command, missionConstraints).length > 0) ||
        (envelope.payload.irreversibilitySuspendGates && nextNode.irreversible_gate === 1);
      if (mustAsk && nextNode.approval_status !== "approved") return askForApproval();
    }

    let approvedChanges: readonly ApprovedChange[] | undefined;
    if (nextNode.approval_status === "approved") {
      try {
        const plan = planStepEdits(parsedNodeScopedInputs, files);
        if (plan) {
          approvedChanges = parseApprovalPreviewJson(nextNode.approval_preview_json)?.changes;
          if (!approvedChanges) return askForApproval(["You approved this step before, but not this exact change, so I ask once more."]);
          if (!isAlreadyApplied(approvedChanges, files) && (!plan.ok || !isApprovedPlan(plan.changes, approvedChanges))) {
            return askForApproval([CHANGED_SINCE_APPROVAL]);
          }
        }
      } catch (err) {
        if (err instanceof MissionEnvelopeError) return this.suspendForEnvelopeViolation(missionId, nextNode.node_id, err.message);
        throw err;
      }
    }

    try {
      verifyEnvelopeForLeafDispatch(envelope, nextNode.capability, row.envelope_pubkey_b64);
    } catch (err) {
      this.mapEnvelopeError(err);
    }

    // Roadmap v9.0 Track 1: Every approved irreversible HTN leaf node MUST obtain a verified
    // Lean 4 TAP proof ticket from the real Verus-verified `astra-vharness-kernel` binary.
    const tapGate = this.resolveTapProofGate();
    if (nextNode.irreversible_gate === 1 && tapGate) {
      const parsedScoped = JSON.parse(nextNode.scoped_inputs_json) as Record<string, unknown>;
      const tapTarget =
        typeof parsedScoped["targetPath"] === "string" && parsedScoped["targetPath"].trim()
          ? parsedScoped["targetPath"].trim()
          : (envelope.payload.allowedWriteRoots[0] ?? nextNode.node_id);
      const tapBaseDir = envelope.payload.allowedWriteRoots[0];
      if (isImmutableFormalSpecPath(tapTarget, tapBaseDir)) {
        throw new DurableHtnError(
          "TAP_PROOF_TICKET_DENIED",
          `Verus vHarness TAP kernel denied irreversible HTN node "${nextNode.node_id}" (ERR_IMMUTABLE_SPEC_EDIT): ${IMMUTABLE_SPEC_BLOCK_REASON}`,
        );
      }
      const tapRes = await tapGate.authorizeTier3Action({
        source: "durable_htn",
        toolName: `durable_htn:${nextNode.capability}`,
        targetPath: tapTarget,
        ...(tapBaseDir ? { baseDir: tapBaseDir } : {}),
        actionInput: { missionId, nodeId: nextNode.node_id, capability: nextNode.capability },
        tier: 3,
        ownerApproved: nextNode.approval_status === "approved" && envelope.payload.approvedByUser,
        ctrace: {
          consent: nextNode.approval_status === "approved" ? "granted" : "missing",
          purpose: "durable_mission_approved",
          erasure: "none",
          tainted: false,
        },
        nowMs: this.now(),
      });
      if (!tapRes.allowed) {
        throw new DurableHtnError(
          "TAP_PROOF_TICKET_DENIED",
          `Verus vHarness TAP kernel denied irreversible HTN node "${nextNode.node_id}" (${tapRes.code}): ${tapRes.reason}`,
        );
      }
    }

    const wsInspect = inspectWorkspaceRoots(envelope);
    if (wsInspect.symlinkViolations.length > 0) {
      return this.suspendForEnvelopeViolation(missionId, nextNode.node_id, wsInspect.symlinkViolations.join("; "));
    }

    const attempt = nextNode.retries + 1;
    const startAt = this.now();
    db.prepare("UPDATE dag_nodes SET state = 'running', started_at_ms = COALESCE(started_at_ms, ?) WHERE mission_id = ? AND node_id = ?").run(startAt, missionId, nextNode.node_id);
    db.prepare("UPDATE missions SET state = 'RUNNING', updated_at_ms = ? WHERE mission_id = ?").run(startAt, missionId);
    await this.persist();

    let envelopeViolationMessage: string | null = null;
    let constraintViolationMessage: string | null = null;
    const primaryRoot = envelope.payload.allowedWriteRoots[0];
    const workerCtx: LeafWorkerContext = {
      missionId,
      nodeId: nextNode.node_id,
      nodeTitle: nextNode.title,
      capability: nextNode.capability,
      attempt,
      allowedWriteRoots: envelope.payload.allowedWriteRoots,
      scopedInputs: parsedNodeScopedInputs,
      groundTruthWorkspaceFingerprint: wsInspect.fingerprint,
      missionGoal: envelope.payload.goal,
      ...(approvedChanges ? { approvedChanges } : {}),
      assertPathWithinEnvelope: (targetPath: string): string => {
        try {
          return assertPathWithinMissionEnvelope(envelope, targetPath);
        } catch (err) {
          envelopeViolationMessage = err instanceof Error ? err.message : String(err);
          throw err;
        }
      },
      assertWriteWithinEnvelope: (
        targetPath: string,
        opKind: "write" | "edit" | "append" | "delete" = "write",
      ): string => {
        if (isImmutableFormalSpecPath(targetPath, primaryRoot)) {
          throw new DurableHtnError("TAP_PROOF_TICKET_DENIED", IMMUTABLE_SPEC_BLOCK_REASON);
        }
        const constraintCheck = checkFileMutationAgainstConstraints(
          targetPath,
          opKind,
          missionConstraints,
          primaryRoot,
        );
        if (!constraintCheck.allowed) {
          constraintViolationMessage = constraintCheck.reason ?? `Prohibited ${opKind}: ${targetPath}`;
          throw new DurableHtnError("CONSTRAINT_VIOLATION", constraintViolationMessage);
        }
        try {
          return assertPathWithinMissionEnvelope(envelope, targetPath);
        } catch (err) {
          envelopeViolationMessage = err instanceof Error ? err.message : String(err);
          throw err;
        }
      },
      assertCommandAllowed: (command: string): void => {
        const constraintCheck = checkCommandAgainstConstraints(
          command,
          missionConstraints,
          primaryRoot,
        );
        if (!constraintCheck.allowed) {
          constraintViolationMessage = constraintCheck.reason ?? `Prohibited command: ${command}`;
          throw new DurableHtnError("CONSTRAINT_VIOLATION", constraintViolationMessage);
        }
      },
      executeNonIdempotentEffect: async <T = unknown>(req: NonIdempotentEffectRequest<T>): Promise<NonIdempotentEffectResult<T>> => {
        const key = req.idempotencyKey.trim();
        if (!key) throw new DurableHtnError("INVALID_MISSION_STATE", "idempotencyKey must be non-empty.");
        const existing = db.prepare("SELECT state, result_json FROM idempotency_keys WHERE idempotency_key = ?").get(key) as
          | { state: string; result_json: string | null }
          | undefined;
        if (existing?.state === "committed") {
          return { replayedFromLedger: true, idempotencyKey: key, result: existing.result_json ? (JSON.parse(existing.result_json) as T) : (undefined as T) };
        }
        if (WRITE_EFFECT_KINDS.has(req.effectKind)) {
          const opKind = req.effectKind === "file_append" ? "append" : req.effectKind === "file_edit" ? "edit" : "write";
          const check = checkFileMutationAgainstConstraints(
            req.target,
            opKind,
            missionConstraints,
            primaryRoot,
          );
          if (!check.allowed) {
            constraintViolationMessage = check.reason ?? `Prohibited ${opKind}: ${req.target}`;
            throw new DurableHtnError("CONSTRAINT_VIOLATION", constraintViolationMessage);
          }
        }
        if (DELETE_EFFECT_KINDS.has(req.effectKind)) {
          const check = checkDeleteAgainstConstraints(req.target, missionConstraints, primaryRoot);
          if (!check.allowed) {
            constraintViolationMessage = check.reason ?? `Prohibited delete: ${req.target}`;
            throw new DurableHtnError("CONSTRAINT_VIOLATION", constraintViolationMessage);
          }
        }
        if (COMMAND_EFFECT_KINDS.has(req.effectKind) && req.payload && typeof req.payload === "object" && !Array.isArray(req.payload)) {
          const cmd = (req.payload as Record<string, unknown>)["command"];
          if (typeof cmd === "string" && cmd.trim()) {
            const check = checkCommandAgainstConstraints(cmd, missionConstraints, primaryRoot);
            if (!check.allowed) {
              constraintViolationMessage = check.reason ?? `Prohibited command: ${cmd}`;
              throw new DurableHtnError("CONSTRAINT_VIOLATION", constraintViolationMessage);
            }
          }
        }
        if (isImmutableFormalSpecPath(req.target, primaryRoot)) {
          throw new DurableHtnError("TAP_PROOF_TICKET_DENIED", IMMUTABLE_SPEC_BLOCK_REASON);
        }
        if (req.effectKind === "fs_write" || req.effectKind === "file_write" || req.effectKind === "file_edit" || req.effectKind === "file_append" || req.target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(req.target)) {
          const check = checkPathWithinMissionEnvelope(envelope, req.target);
          if (!check.allowed) {
            envelopeViolationMessage = check.reason ?? `Out-of-envelope write: ${req.target}`;
            throw new MissionEnvelopeError("ENVELOPE_WRITE_OUT_OF_BOUNDS", envelopeViolationMessage);
          }
        }
        if (req.reversible === false && tapGate) {
          const effTap = await tapGate.authorizeTier3Action({
            source: "durable_htn",
            toolName: `durable_htn:${req.effectKind}`,
            targetPath: req.target,
            ...(envelope.payload.allowedWriteRoots[0]
              ? { baseDir: envelope.payload.allowedWriteRoots[0] }
              : {}),
            actionInput: req.payload,
            tier: 3,
            ownerApproved:
              envelope.payload.approvedByUser &&
              (nextNode.irreversible_gate !== 1 || nextNode.approval_status === "approved"),
            ctrace: {
              consent: envelope.payload.approvedByUser ? "granted" : "missing",
              purpose: "durable_mission_approved",
              erasure: "none",
              tainted: false,
            },
            nowMs: this.now(),
          });
          if (!effTap.allowed) {
            throw new DurableHtnError(
              "TAP_PROOF_TICKET_DENIED",
              `Verus vHarness TAP kernel denied irreversible effect "${req.effectKind}" on "${req.target}" (${effTap.code}): ${effTap.reason}`,
            );
          }
        }
        const payloadSha = sha256Hex(JSON.stringify(req.payload ?? null));
        const result = await req.execute();
        const committedAt = this.now();
        db.prepare(
          `INSERT INTO idempotency_keys (idempotency_key, mission_id, node_id, effect_kind, target, payload_sha256, state, result_json, committed_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?)
           ON CONFLICT(idempotency_key) DO UPDATE SET state = 'committed', result_json = excluded.result_json, committed_at_ms = excluded.committed_at_ms`,
        ).run(key, missionId, nextNode.node_id, req.effectKind, req.target, payloadSha, JSON.stringify(result ?? null), committedAt);
        db.prepare(
          `INSERT INTO side_effect_ledger (ledger_id, mission_id, node_id, idempotency_key, effect_kind, target, reversible, status, detail, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?)`,
        ).run(`se-${randomUUID().slice(0, 12)}`, missionId, nextNode.node_id, key, req.effectKind, req.target, req.reversible ? 1 : 0, `Committed ${req.effectKind} on ${req.target}`, committedAt);
        await this.persist();
        if (req.onAfterCommitBeforeAck) await req.onAfterCommitBeforeAck();
        return { replayedFromLedger: false, idempotencyKey: key, result };
      },
      recordMutationExpectation: (rec): void => {
        db.prepare(
          `INSERT OR REPLACE INTO mutation_expectations
           (mission_id, node_id, relative_path, resolved_path, before_sha256, after_sha256, edit_spec_json, changed_lines_json, required_substrings_json, forbidden_substrings_json, unified_diff, recorded_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          missionId,
          nextNode.node_id,
          rec.relativePath,
          rec.resolvedPath,
          rec.beforeSha256,
          rec.afterSha256,
          JSON.stringify(rec.editSpec),
          JSON.stringify(rec.changedLineNumbers),
          JSON.stringify(rec.requiredSubstrings),
          JSON.stringify(rec.forbiddenSubstrings),
          rec.unifiedDiff,
          this.now(),
        );
      },
      getMutationExpectations: (filter): MutationExpectationRecord[] => {
        const clauses = ["mission_id = ?"];
        const params: Array<string> = [missionId];
        if (filter?.nodeId) {
          clauses.push("node_id = ?");
          params.push(filter.nodeId);
        }
        if (filter?.relativePath) {
          clauses.push("relative_path = ?");
          params.push(filter.relativePath);
        }
        const rows = db
          .prepare(
            `SELECT mission_id, node_id, relative_path, resolved_path, before_sha256, after_sha256, edit_spec_json, changed_lines_json, required_substrings_json, forbidden_substrings_json, unified_diff, recorded_at_ms
             FROM mutation_expectations WHERE ${clauses.join(" AND ")} ORDER BY recorded_at_ms DESC`,
          )
          .all(...params) as Array<{
          mission_id: string;
          node_id: string;
          relative_path: string;
          resolved_path: string;
          before_sha256: string | null;
          after_sha256: string;
          edit_spec_json: string;
          changed_lines_json: string;
          required_substrings_json: string;
          forbidden_substrings_json: string;
          unified_diff: string;
          recorded_at_ms: number;
        }>;
        return rows.map((r) => ({
          missionId: r.mission_id,
          nodeId: r.node_id,
          relativePath: r.relative_path,
          resolvedPath: r.resolved_path,
          beforeSha256: r.before_sha256,
          afterSha256: r.after_sha256,
          editSpec: JSON.parse(r.edit_spec_json) as Record<string, unknown>,
          changedLineNumbers: JSON.parse(r.changed_lines_json) as number[],
          requiredSubstrings: JSON.parse(r.required_substrings_json) as string[],
          forbiddenSubstrings: JSON.parse(r.forbidden_substrings_json) as string[],
          unifiedDiff: r.unified_diff,
          recordedAtMs: r.recorded_at_ms,
        }));
      },
    };

    let outcome: LeafWorkerOutcome;
    try {
      outcome = await workerExecutor(workerCtx);
    } catch (err) {
      if (err instanceof DurableHtnError && err.code === "CONSTRAINT_VIOLATION") {
        return this.suspendForConstraintViolation(
          missionId,
          nextNode.node_id,
          constraintViolationMessage ?? err.message,
        );
      }
      if (err instanceof DurableHtnError && err.code === "TAP_PROOF_TICKET_DENIED") {
        throw err;
      }
      if (err instanceof MissionEnvelopeError && err.code === "ENVELOPE_WRITE_OUT_OF_BOUNDS") {
        return this.suspendForEnvelopeViolation(missionId, nextNode.node_id, envelopeViolationMessage ?? err.message);
      }
      const msg = err instanceof Error ? err.message : String(err);
      outcome = { ok: false, summary: msg, errorMessage: msg };
    }

    for (const wp of outcome.writtenPaths ?? []) {
      const check = checkPathWithinMissionEnvelope(envelope, wp);
      if (!check.allowed) {
        return this.suspendForEnvelopeViolation(missionId, nextNode.node_id, check.reason ?? `Worker reported out-of-envelope write "${wp}".`);
      }
    }

    // Unified Action Verification (`surface: "mission"`): verify leaf completion claims against
    // real execution receipts whenever receipts are supplied or leaf execution failed.
    if (!outcome.followUp && (outcome.verifiedReceipts !== undefined || !outcome.ok)) {
      const leafReceipts =
        outcome.verifiedReceipts && outcome.verifiedReceipts.length > 0
          ? outcome.verifiedReceipts
          : !outcome.ok
            ? [
                buildMissionVerifiedToolReceipt({
                  tool: nextNode.capability,
                  input: JSON.stringify({ missionId, nodeId: nextNode.node_id }),
                  result: outcome.errorMessage ?? outcome.summary,
                  outcome: "failed",
                }),
              ]
            : [];
      const verification = verifySurfaceActionClaimsSync({
        surface: "mission",
        text: outcome.summary,
        receipts: leafReceipts,
      });
      if (!verification.verified && verification.text) {
        outcome = {
          ...outcome,
          summary: verification.text,
        };
      }
    }

    const doneAt = this.now();
    const deltaVirtualMs = Math.max(0, Math.trunc(outcome.durationVirtualMs ?? nextNode.estimated_duration_ms));
    const deltaTokens = Math.max(0, Math.trunc(outcome.tokensUsed ?? 1_500));
    const deltaLanCalls = Math.max(0, Math.trunc(outcome.lanCallsUsed ?? 0));
    db.prepare("UPDATE missions SET elapsed_virtual_ms = elapsed_virtual_ms + ?, tokens_used = tokens_used + ?, lan_calls_used = lan_calls_used + ?, updated_at_ms = ? WHERE mission_id = ?").run(
      deltaVirtualMs,
      deltaTokens,
      deltaLanCalls,
      doneAt,
      missionId,
    );

    if (outcome.followUp) {
      const reason = outcome.summary.slice(0, 600);
      const setNode = (nodeId: string, fields: string): void => {
        db.prepare(`UPDATE dag_nodes SET ${fields} WHERE mission_id = ? AND node_id = ?`).run(missionId, nodeId);
      };
      switch (outcome.followUp.kind) {
        case "not_possible":
          return this.endWithoutChange(missionId, nextNode.node_id, "NEEDS_CLEARER_GOAL", reason);
        case "discarded":
          return this.endWithoutChange(missionId, nextNode.node_id, "ABORTED_USER_REJECTED", reason);
        case "ask_again":
          return askForApproval([CHANGED_SINCE_APPROVAL]);
        case "wait_for_apply":
          db.prepare("UPDATE dag_nodes SET state = 'pending', last_output_summary = ? WHERE mission_id = ? AND node_id = ?").run(reason.slice(0, 400), missionId, nextNode.node_id);
          db.prepare("UPDATE missions SET state = 'WAITING_FOR_APPLY', updated_at_ms = ? WHERE mission_id = ?").run(doneAt, missionId);
          await this.persist();
          return { missionId, state: "WAITING_FOR_APPLY", executedNodeId: nextNode.node_id, outcome: "waiting_for_apply", message: reason, mission: this.buildMissionView(missionId) };
        case "redo":
          setNode(nextNode.node_id, "state = 'pending'");
          setNode(outcome.followUp.nodeId, "state = 'pending', approval_status = 'none', approval_preview_json = NULL, finished_at_ms = NULL");
          db.prepare("UPDATE missions SET state = 'READY', updated_at_ms = ? WHERE mission_id = ?").run(doneAt, missionId);
          await this.persist();
          return { missionId, state: "READY", executedNodeId: nextNode.node_id, outcome: "node_retry_scheduled", message: reason, mission: this.buildMissionView(missionId) };
      }
    }

    if (outcome.ok && outcome.skipped === true) {
      const actionHash = sha256Hex(`${nextNode.node_id}:skipped:${outcome.actionSignature ?? outcome.summary}`).slice(0, 20);
      db.prepare("UPDATE dag_nodes SET state = 'skipped', last_output_summary = ?, finished_at_ms = ? WHERE mission_id = ? AND node_id = ?").run(outcome.summary.slice(0, 400), doneAt, missionId, nextNode.node_id);
      db.prepare("INSERT INTO node_checkpoints (checkpoint_id, mission_id, node_id, attempt, status, action_hash, error_hash, workspace_fingerprint, summary, created_at_ms) VALUES (?, ?, ?, ?, 'skipped', ?, NULL, ?, ?, ?)").run(
        `cp-${randomUUID().slice(0, 12)}`, missionId, nextNode.node_id, attempt, actionHash, wsInspect.fingerprint, outcome.summary.slice(0, 300), doneAt,
      );
      const finished = this.finishIfSettled(missionId, nextNode.node_id);
      if (!finished) db.prepare("UPDATE missions SET state = 'READY', updated_at_ms = ? WHERE mission_id = ?").run(doneAt, missionId);
      await this.persist();
      return finished ?? {
        missionId,
        state: "READY",
        executedNodeId: nextNode.node_id,
        outcome: "node_skipped",
        message: `Step "${nextNode.title}" was not needed: ${outcome.summary.slice(0, 120)}`,
        mission: this.buildMissionView(missionId),
      };
    }

    if (outcome.ok) {
      const actionHash = sha256Hex(`${nextNode.node_id}:ok:${outcome.actionSignature ?? outcome.summary}`).slice(0, 20);
      db.prepare("UPDATE dag_nodes SET state = 'completed', last_output_summary = ?, finished_at_ms = ? WHERE mission_id = ? AND node_id = ?").run(outcome.summary.slice(0, 400), doneAt, missionId, nextNode.node_id);
      db.prepare("INSERT INTO node_checkpoints (checkpoint_id, mission_id, node_id, attempt, status, action_hash, error_hash, workspace_fingerprint, summary, created_at_ms) VALUES (?, ?, ?, ?, 'completed', ?, NULL, ?, ?, ?)").run(
        `cp-${randomUUID().slice(0, 12)}`, missionId, nextNode.node_id, attempt, actionHash, wsInspect.fingerprint, outcome.summary.slice(0, 300), doneAt,
      );
      const finished = this.finishIfSettled(missionId, nextNode.node_id);
      if (!finished) db.prepare("UPDATE missions SET state = 'READY', updated_at_ms = ? WHERE mission_id = ?").run(doneAt, missionId);
      await this.persist();
      const cgDone = this.resolveCausalGround();
      if (cgDone) {
        await cgDone.hydrateIfPersisted().catch(() => undefined);
        const parsedScoped = JSON.parse(nextNode.scoped_inputs_json) as Record<string, unknown>;
        const targetPaths = [
          ...(outcome.writtenPaths ?? []),
          ...(typeof parsedScoped["artifactPath"] === "string" ? [parsedScoped["artifactPath"]] : []),
        ];
        cgDone.causalGraph.observeToolExecution({
          toolName: `durable_htn:${nextNode.capability}`,
          targetPaths,
          ...(typeof parsedScoped["command"] === "string"
            ? { command: parsedScoped["command"] }
            : {}),
          succeeded: true,
          exitCode: 0,
          latencyMs: deltaVirtualMs,
          outputExcerpt: outcome.summary.slice(0, 240),
          provenance: "htn_mission",
          sourceEventId: `${missionId}:${nextNode.node_id}`,
          observedAtMs: doneAt,
        });
      }
      return finished ?? {
        missionId,
        state: "READY",
        executedNodeId: nextNode.node_id,
        outcome: "node_completed",
        message: `Step "${nextNode.title}" is done: ${outcome.summary.slice(0, 120)}`,
        mission: this.buildMissionView(missionId),
      };
    }

    const failDetail = (outcome.errorMessage ?? outcome.summary).trim().slice(0, 220);
    const errorHash = sha256Hex(`${nextNode.node_id}:${outcome.actionSignature ?? "fail"}:${outcome.errorMessage ?? outcome.summary}`).slice(0, 24);
    const nextRetries = nextNode.retries + 1;
    db.prepare("INSERT INTO node_checkpoints (checkpoint_id, mission_id, node_id, attempt, status, action_hash, error_hash, workspace_fingerprint, summary, created_at_ms) VALUES (?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?)").run(
      `cp-${randomUUID().slice(0, 12)}`, missionId, nextNode.node_id, attempt, errorHash, errorHash, wsInspect.fingerprint, (outcome.errorMessage ?? outcome.summary).slice(0, 300), doneAt,
    );
    const repeatedCount = Number((db.prepare("SELECT COUNT(*) AS n FROM node_checkpoints WHERE mission_id = ? AND node_id = ? AND error_hash = ?").get(missionId, nextNode.node_id, errorHash) as { n: number })?.n ?? 0);

    if (repeatedCount >= LOOP_BREAKER_THRESHOLD || nextRetries > nextNode.max_retries) {
      const title = nextNode.title.replace(/ \(fresh start \d+\)$/, "");
      const attempts = nextRetries === 1 ? "once" : `${nextRetries} times`;
      const refreshed = this.loadMissionRow(missionId);
      if (refreshed.replan_count < MAX_BOUNDED_REPLANS) {
        const nextReplan = refreshed.replan_count + 1;
        const recoveryNodeId = `${nextNode.node_id}-replan-${nextReplan}`;
        db.prepare("UPDATE dag_nodes SET state = 'replan_replaced', retries = ?, last_error_hash = ?, last_output_summary = ? WHERE mission_id = ? AND node_id = ?").run(
          nextRetries, errorHash, `Failed ${attempts} and starts over: ${failDetail}`.slice(0, 400), missionId, nextNode.node_id,
        );
        for (const candidate of nodes) {
          const deps = JSON.parse(candidate.depends_on_json) as string[];
          if (deps.includes(nextNode.node_id)) {
            db.prepare("UPDATE dag_nodes SET depends_on_json = ? WHERE mission_id = ? AND node_id = ?").run(
              JSON.stringify(deps.map((d) => (d === nextNode.node_id ? recoveryNodeId : d))), missionId, candidate.node_id,
            );
          }
        }
        db.prepare(
          `INSERT INTO dag_nodes (mission_id, node_id, seq, title, capability, depends_on_json, estimated_duration_ms, state, retries, max_retries, irreversible_gate, approval_status, approval_preview_json, scoped_inputs_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
        ).run(
          missionId, recoveryNodeId, nextNode.seq, `${title} (fresh start ${nextReplan})`, nextNode.capability,
          nextNode.depends_on_json, Math.min(nextNode.estimated_duration_ms, MAX_LEAF_NODE_DURATION_MS), nextNode.max_retries,
          nextNode.irreversible_gate, nextNode.approval_status, nextNode.approval_preview_json ?? null,
          JSON.stringify({ ...(JSON.parse(nextNode.scoped_inputs_json) as Record<string, unknown>), replannedFrom: nextNode.node_id, avoidErrorHash: errorHash }),
        );
        db.prepare("UPDATE missions SET state = 'READY', replan_count = ?, updated_at_ms = ? WHERE mission_id = ?").run(nextReplan, doneAt, missionId);
        await this.persist();
        return { missionId, state: "READY", executedNodeId: nextNode.node_id, outcome: "loop_breaker_replanned", message: `Step "${title}" failed ${attempts}. I start it over: ${failDetail}`, mission: this.buildMissionView(missionId) };
      }

      const haltMsg = `Step "${title}" failed again after ${MAX_BOUNDED_REPLANS} fresh starts, so I stopped: ${failDetail}`.slice(0, 400);
      db.prepare("UPDATE dag_nodes SET state = 'loop_halted', retries = ?, last_error_hash = ?, last_output_summary = ? WHERE mission_id = ? AND node_id = ?").run(nextRetries, errorHash, haltMsg, missionId, nextNode.node_id);
      db.prepare("UPDATE missions SET state = 'HALTED_LOOP_BREAKER', halt_reason = ?, updated_at_ms = ? WHERE mission_id = ?").run(haltMsg, doneAt, missionId);
      await this.persist();
      return { missionId, state: "HALTED_LOOP_BREAKER", executedNodeId: nextNode.node_id, outcome: "loop_breaker_halted", message: haltMsg, mission: this.buildMissionView(missionId) };
    }

    db.prepare("UPDATE dag_nodes SET state = 'pending', retries = ?, last_error_hash = ?, last_output_summary = ? WHERE mission_id = ? AND node_id = ?").run(
      nextRetries, errorHash, `Retry ${nextRetries}/${nextNode.max_retries}: ${(outcome.errorMessage ?? outcome.summary).slice(0, 200)}`, missionId, nextNode.node_id,
    );
    db.prepare("UPDATE missions SET state = 'READY', updated_at_ms = ? WHERE mission_id = ?").run(doneAt, missionId);
    await this.persist();
    return { missionId, state: "READY", executedNodeId: nextNode.node_id, outcome: "node_retry_scheduled", message: `Step "${nextNode.title}" did not work; I try it again (${nextRetries} of ${nextNode.max_retries}).`, mission: this.buildMissionView(missionId) };
  }

  /** The files a mission's steps may look at, resolved inside its signed folders. */
  private openFiles(envelope: SignedMissionEnvelope, exclusionPolicy: ExclusionPolicy | undefined): MissionFiles {
    return openMissionFiles({
      root: envelope.payload.allowedWriteRoots[0] ?? ".",
      resolvePath: (path) => assertPathWithinMissionEnvelope(envelope, path),
      ...(exclusionPolicy ? { exclusionPolicy } : {}),
    });
  }

  /** Parks a step with a card that shows what it would do, unless it can't be done or already is. */
  private async askForApproval(
    missionId: string,
    node: DagNodeRow,
    context: {
      readonly envelope: SignedMissionEnvelope;
      readonly files: MissionFiles;
      /** Every restriction in the goal, in its own words. */
      readonly rules: readonly string[];
      /** The ones no rule could be made of. */
      readonly unchecked: readonly string[];
      readonly extraNotes: readonly string[];
    },
  ): Promise<StepMissionResult> {
    const db = this.requireDb();
    const kept = lineRulesKeptByStep(context.envelope.payload.goal, inputsOf(node));
    const unchecked = context.unchecked.filter((rule) => !kept.includes(rule));
    const open = [...new Set([...unchecked, ...limitsOf(inputsOf(node)), ...fileRulesOpenForStep(context.rules, inputsOf(node))])];
    const notes = [
      ...context.extraNotes,
      ...(kept.length > 0 ? [`This step keeps to what your goal says: ${kept.map((c) => `"${c}"`).join(" and ")}.`] : []),
      ...(open.length > 0
        ? [`Your goal also says ${open.map((c) => `"${c}"`).join(" and ")}. I can't be sure to check that, so please compare it with this step.`]
        : []),
    ];
    let prepared;
    try {
      prepared = prepareStepApproval(
        { title: node.title, scopedInputs: inputsOf(node) },
        { files: context.files, root: context.envelope.payload.allowedWriteRoots[0] ?? "", extraNotes: notes },
      );
    } catch (err) {
      if (err instanceof MissionEnvelopeError) return this.suspendForEnvelopeViolation(missionId, node.node_id, err.message);
      throw err;
    }
    if (prepared.kind === "not_possible") {
      return this.endWithoutChange(missionId, node.node_id, "NEEDS_CLEARER_GOAL", prepared.reason);
    }
    const at = this.now();
    if (prepared.kind === "already_done") {
      this.skipStep(missionId, node, prepared.reason, at);
      const finished = this.finishIfSettled(missionId, node.node_id);
      if (!finished) db.prepare("UPDATE missions SET state = 'READY', updated_at_ms = ? WHERE mission_id = ?").run(at, missionId);
      await this.persist();
      return finished ?? { missionId, state: "READY", executedNodeId: node.node_id, outcome: "node_skipped", message: prepared.reason, mission: this.buildMissionView(missionId) };
    }
    const reason =
      unchecked.length > 0
        ? `Mission goal includes restriction(s) that could not be enforced automatically (${unchecked.join("; ")}). Confirm "${node.title}" before executing.`
        : `Action "${node.title}" parked in AWAITING_USER_APPROVAL strictly before execution.`;
    db.prepare("UPDATE dag_nodes SET state = 'awaiting_approval', approval_status = 'pending', approval_reason = ?, approval_preview_json = ? WHERE mission_id = ? AND node_id = ?").run(
      reason, JSON.stringify(prepared.preview), missionId, node.node_id,
    );
    db.prepare("UPDATE missions SET state = 'AWAITING_USER_APPROVAL', updated_at_ms = ? WHERE mission_id = ?").run(at, missionId);
    await this.persist();
    return {
      missionId,
      state: "AWAITING_USER_APPROVAL",
      executedNodeId: node.node_id,
      outcome: "awaiting_user_approval",
      message: `"${node.title}" waits for your approval. Look at what it will do, then approve or reject it.`,
      mission: this.buildMissionView(missionId),
    };
  }

  /** Marks a step as not needed, along with the check that would have followed it. */
  private skipStep(missionId: string, node: DagNodeRow, summary: string, at: number): void {
    const db = this.requireDb();
    const skip = db.prepare("UPDATE dag_nodes SET state = 'skipped', last_output_summary = ?, finished_at_ms = ? WHERE mission_id = ? AND node_id = ?");
    skip.run(summary.slice(0, 400), at, missionId, node.node_id);
    for (const other of this.loadNodes(missionId)) {
      if (other.state === "pending" && inputsOf(other)["sourceEditNodeId"] === node.node_id) {
        skip.run("Nothing was changed, so there is nothing to check.", at, missionId, other.node_id);
      }
    }
  }

  /**
   * Ends a mission whose steps are all settled. It counts as completed only when at least one step
   * did something. Preparing and checking steps do not count, and neither does looking when there
   * was something else to do.
   */
  private finishIfSettled(missionId: string, nodeId: string | null): StepMissionResult | null {
    const nodes = this.loadNodes(missionId);
    if (!nodes.every(isSettled)) return null;
    const own = nodes.filter((n) => !isSupportingStep(inputsOf(n)));
    const isLooking = (n: DagNodeRow): boolean => {
      const inputs = inputsOf(n);
      return n.capability === "read_only_research" ? inputs["phase"] !== "web_search" : n.capability === "ui_verify" && !inputs["stagingOrigin"] && !inputs["artifactPath"];
    };
    const done = own.filter((n) => n.state === "completed");
    const onlyLooked = done.length > 0 && done.every(isLooking);
    const didSomething = done.length > 0 && !(onlyLooked && own.some((n) => n.state === "skipped" && !isLooking(n)));
    const skipped = nodes
      .filter((n) => n.state === "skipped" && !isSupportingStep(inputsOf(n)))
      .map((n) => n.last_output_summary?.trim() ?? "")
      .filter(Boolean);
    const notes = [
      ...new Set([
        ...skipped,
        ...partsNotDone(nodes.map(inputsOf)),
        ...done.flatMap((n) => {
          const query = inputsOf(n)["query"];
          return typeof query === "string" && FOUND_NOTHING_RE.test(n.last_output_summary ?? "") ? [`I found nothing for "${query}".`] : [];
        }),
        ...(onlyLooked && didSomething ? ["I only looked, so nothing was changed. To have what is in a file written down, write for example: Write a summary of notes.txt to report.md."] : []),
      ]),
    ].join(" ");
    const state: DurableMissionState = didSomething ? "COMPLETED" : "NOTHING_DONE";
    const reason = didSomething ? notes || null : `Nothing was done. ${notes || "No step had anything to do."}`;
    this.requireDb()
      .prepare("UPDATE missions SET state = ?, halt_reason = ?, updated_at_ms = ? WHERE mission_id = ?")
      .run(state, reason?.slice(0, 1_000) ?? null, this.now(), missionId);
    return {
      missionId,
      state,
      executedNodeId: nodeId,
      outcome: didSomething ? "mission_completed" : "nothing_done",
      message: didSomething ? `${leavesPartsUndone(nodes.map(inputsOf)) ? "The other steps are done." : "All steps are done."}${notes ? ` ${notes}` : ""}` : (reason ?? ""),
      mission: this.buildMissionView(missionId),
    };
  }

  /** Ends a mission at a step that is not carried out, saying what was changed before it, if anything. */
  private async endWithoutChange(
    missionId: string,
    nodeId: string,
    state: "NEEDS_CLEARER_GOAL" | "ABORTED_USER_REJECTED",
    reason: string,
  ): Promise<StepMissionResult> {
    const db = this.requireDb();
    const at = this.now();
    const nodes = this.loadNodes(missionId);
    const here = nodes.find((n) => n.node_id === nodeId);
    // The edit this step checks was only staged.
    const staged = here ? inputsOf(here)["sourceEditNodeId"] : undefined;
    const earlier = nodes.filter((n) => n.state === "completed" && n.node_id !== staged && isMutatingHtnNode(specOf(n)));
    const message = `${reason} ${earlier.length > 0 ? `Already done before this: ${earlier.map((n) => n.title).join("; ")}.` : "Nothing was changed."}`;
    db.prepare("UPDATE dag_nodes SET state = ?, last_output_summary = ? WHERE mission_id = ? AND node_id = ?").run(
      state === "NEEDS_CLEARER_GOAL" ? "failed" : "rejected", reason.slice(0, 400), missionId, nodeId,
    );
    db.prepare("UPDATE missions SET state = ?, halt_reason = ?, updated_at_ms = ? WHERE mission_id = ?").run(state, message.slice(0, 1_000), at, missionId);
    await this.persist();
    return { missionId, state, executedNodeId: nodeId, outcome: state === "NEEDS_CLEARER_GOAL" ? "needs_clearer_goal" : "aborted_user_rejected", message, mission: this.buildMissionView(missionId) };
  }

  /**
   * Ends a new mission right away when one of its steps can't be done or when none is left, so that
   * nobody has to step through it to find out. Returns null for a mission that can start.
   */
  async closeIfNothingCanRun(missionId: string): Promise<StepMissionResult | null> {
    await this.load();
    const nodes = this.loadNodes(missionId);
    for (const node of nodes) {
      const reason = isSettled(node) ? null : cannotDoReason(inputsOf(node));
      if (reason !== null) return this.endWithoutChange(missionId, node.node_id, "NEEDS_CLEARER_GOAL", reason);
    }
    if (!nodes.every((n) => nothingToDoReason(inputsOf(n)) !== null)) return null;
    const at = this.now();
    for (const node of nodes) this.skipStep(missionId, node, nothingToDoReason(inputsOf(node)) ?? "", at);
    const finished = this.finishIfSettled(missionId, null);
    await this.persist();
    return finished;
  }

  private async suspendForConstraintViolation(missionId: string, nodeId: string, detail: string): Promise<StepMissionResult> {
    const db = this.requireDb();
    const at = this.now();
    db.prepare("UPDATE dag_nodes SET state = 'rejected', last_output_summary = ? WHERE mission_id = ? AND node_id = ?").run(`CONSTRAINT_VIOLATION: ${detail.slice(0, 300)}`, missionId, nodeId);
    db.prepare("INSERT INTO side_effect_ledger (ledger_id, mission_id, node_id, idempotency_key, effect_kind, target, reversible, status, detail, created_at_ms) VALUES (?, ?, ?, NULL, 'constraint_violation_blocked', 'prohibited_action', 1, 'blocked', ?, ?)").run(
      `se-${randomUUID().slice(0, 12)}`, missionId, nodeId, detail.slice(0, 400), at,
    );
    db.prepare("UPDATE missions SET state = 'ENVELOPE_VIOLATION_SUSPENDED', halt_reason = 'CONSTRAINT_VIOLATION', violation_detail = ?, updated_at_ms = ? WHERE mission_id = ?").run(detail.slice(0, 400), at, missionId);
    await this.persist();
    return { missionId, state: "ENVELOPE_VIOLATION_SUSPENDED", executedNodeId: nodeId, outcome: "envelope_violation_suspended", message: `CONSTRAINT VIOLATION BLOCKED: ${detail}`, mission: this.buildMissionView(missionId) };
  }

  private async suspendForEnvelopeViolation(missionId: string, nodeId: string, detail: string): Promise<StepMissionResult> {
    const db = this.requireDb();
    const at = this.now();
    db.prepare("UPDATE dag_nodes SET state = 'failed', last_output_summary = ? WHERE mission_id = ? AND node_id = ?").run(`ENVELOPE_VIOLATION: ${detail.slice(0, 300)}`, missionId, nodeId);
    db.prepare("INSERT INTO side_effect_ledger (ledger_id, mission_id, node_id, idempotency_key, effect_kind, target, reversible, status, detail, created_at_ms) VALUES (?, ?, ?, NULL, 'envelope_violation_blocked', 'out_of_bounds', 1, 'blocked', ?, ?)").run(
      `se-${randomUUID().slice(0, 12)}`, missionId, nodeId, detail.slice(0, 400), at,
    );
    db.prepare("UPDATE missions SET state = 'ENVELOPE_VIOLATION_SUSPENDED', halt_reason = 'ENVELOPE_WRITE_OUT_OF_BOUNDS', violation_detail = ?, updated_at_ms = ? WHERE mission_id = ?").run(detail.slice(0, 400), at, missionId);
    await this.persist();
    return { missionId, state: "ENVELOPE_VIOLATION_SUSPENDED", executedNodeId: nodeId, outcome: "envelope_violation_suspended", message: `KILL CRITERION TRIGGERED: ${detail}`, mission: this.buildMissionView(missionId) };
  }

  async resolveApproval(missionId: string, nodeId: string, decision: "approve" | "reject"): Promise<DurableHtnMissionView> {
    if (decision !== "approve" && decision !== "reject") {
      throw new DurableHtnError("INVALID_MISSION_STATE", "Approval decision must be exact 'approve' or 'reject'.");
    }
    await this.load();
    const db = this.requireDb();
    const row = this.loadMissionRow(missionId);
    const envelope = this.parseAndVerifyMissionEnvelope(row);
    if (row.state !== "AWAITING_USER_APPROVAL") {
      throw new DurableHtnError(
        "INVALID_MISSION_STATE",
        `Cannot resolve approval while mission "${missionId}" is in state "${row.state}" (expected AWAITING_USER_APPROVAL).`,
      );
    }
    const node = db.prepare("SELECT * FROM dag_nodes WHERE mission_id = ? AND node_id = ?").get(missionId, nodeId) as DagNodeRow | undefined;
    if (!node) throw new DurableHtnError("NODE_NOT_FOUND", `Node "${nodeId}" not found in mission "${missionId}".`);
    if (node.state !== "awaiting_approval") {
      throw new DurableHtnError(
        "INVALID_MISSION_STATE",
        `Node "${nodeId}" is not waiting for approval (state="${node.state}").`,
      );
    }
    if (decision === "approve") {
      const constraints = extractMissionConstraints(envelope.payload.goal);
      const violation = inspectNodeConstraintViolation(
        {
          nodeId: node.node_id,
          capability: node.capability,
          scopedInputs: JSON.parse(node.scoped_inputs_json) as Record<string, unknown>,
        },
        constraints,
        envelope.payload.allowedWriteRoots[0],
      );
      if (violation) {
        await this.suspendForConstraintViolation(missionId, nodeId, violation);
        throw new DurableHtnError("CONSTRAINT_VIOLATION", violation);
      }
    }
    const at = this.now();
    if (decision === "approve") {
      db.prepare("UPDATE dag_nodes SET state = 'pending', approval_status = 'approved', approval_reason = 'Approved by user' WHERE mission_id = ? AND node_id = ?").run(missionId, nodeId);
      db.prepare("UPDATE missions SET state = 'READY', updated_at_ms = ? WHERE mission_id = ?").run(at, missionId);
    } else {
      db.prepare("UPDATE dag_nodes SET state = 'rejected', approval_status = 'rejected', approval_reason = 'Rejected by user' WHERE mission_id = ? AND node_id = ?").run(missionId, nodeId);
      db.prepare("UPDATE missions SET state = 'ABORTED_USER_REJECTED', halt_reason = 'Irreversible gate rejected by user', updated_at_ms = ? WHERE mission_id = ?").run(at, missionId);
    }
    await this.persist();
    return this.buildMissionView(missionId);
  }

  async reconcileMissionGroundTruth(missionId: string): Promise<GroundTruthReconcileResult> {
    await this.load();
    const db = this.requireDb();
    const row = this.loadMissionRow(missionId);
    const envelope = this.parseAndVerifyMissionEnvelope(row);
    const ws = inspectWorkspaceRoots(envelope);
    const violations = [...ws.symlinkViolations];

    const ledgerRows = db.prepare("SELECT effect_kind, target, status FROM side_effect_ledger WHERE mission_id = ?").all(missionId) as { effect_kind: string; target: string; status: string }[];
    for (const entry of ledgerRows) {
      if (entry.status === "blocked") continue;
      if (entry.effect_kind === "fs_write" || entry.target.startsWith("/")) {
        const check = checkPathWithinMissionEnvelope(envelope, entry.target);
        if (!check.allowed) violations.push(check.reason ?? `Recorded side effect outside CoW bounds: ${entry.target}`);
      }
    }
    if (violations.length > 0 && row.state !== "ENVELOPE_VIOLATION_SUSPENDED") {
      db.prepare("UPDATE missions SET state = 'ENVELOPE_VIOLATION_SUSPENDED', halt_reason = 'RECONCILER_ENVELOPE_VIOLATION', violation_detail = ?, updated_at_ms = ? WHERE mission_id = ?").run(violations.join("; ").slice(0, 400), this.now(), missionId);
      await this.persist();
    }
    const updated = this.loadMissionRow(missionId);
    return { ok: violations.length === 0, missionId, state: updated.state, workspaceFingerprint: ws.fingerprint, checkedPaths: ws.checkedPaths, violations };
  }

  async listMissions(): Promise<DurableHtnMissionView[]> {
    await this.load();
    const rows = this.requireDb().prepare("SELECT mission_id FROM missions ORDER BY updated_at_ms DESC").all() as { mission_id: string }[];
    return rows.map((r) => this.buildMissionView(r.mission_id));
  }

  async getMission(missionId: string): Promise<DurableHtnMissionView> {
    await this.load();
    return this.buildMissionView(missionId);
  }

  async getStorageStatus(): Promise<DurableHtnStorageView> {
    const persisted = existsSync(this.sealedFilePath);
    const sealedBytes = persisted ? statSync(this.sealedFilePath).size : 0;
    if (!this.db || !this.loaded) {
      return { sealedFile: DURABLE_HTN_SEALED_FILE, persisted, sealedBytes, missionCount: 0, totalSideEffectsLogged: 0, totalIdempotencyKeys: 0 };
    }
    const db = this.db;
    return {
      sealedFile: DURABLE_HTN_SEALED_FILE,
      persisted,
      sealedBytes,
      missionCount: Number((db.prepare("SELECT COUNT(*) AS n FROM missions").get() as { n: number })?.n ?? 0),
      totalSideEffectsLogged: Number((db.prepare("SELECT COUNT(*) AS n FROM side_effect_ledger").get() as { n: number })?.n ?? 0),
      totalIdempotencyKeys: Number((db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys").get() as { n: number })?.n ?? 0),
    };
  }

  private buildMissionView(missionId: string): DurableHtnMissionView {
    const db = this.requireDb();
    const row = this.loadMissionRow(missionId);
    const envelope = JSON.parse(row.envelope_json) as SignedMissionEnvelope;
    let signatureVerified: boolean;
    try {
      verifyMissionEnvelope(envelope, row.envelope_pubkey_b64);
      signatureVerified = true;
    } catch {
      signatureVerified = false;
    }
    const nodes: DurableHtnNodeView[] = this.loadNodes(missionId).map((n) => {
      const approvalPreview = parseApprovalPreviewJson(n.approval_preview_json);
      return {
        nodeId: n.node_id,
        seq: n.seq,
        title: n.title,
        capability: n.capability,
        estimatedDurationMs: n.estimated_duration_ms,
        state: n.state,
        retries: n.retries,
        maxRetries: n.max_retries,
        irreversibleGate: n.irreversible_gate === 1,
        approvalStatus: n.approval_status,
        lastOutputSummary: n.last_output_summary,
        ...(approvalPreview ? { approvalPreview } : {}),
      };
    });
    const pendingGateNode = nodes.find((n) => n.state === "awaiting_approval") ?? null;
    const pendingGate = pendingGateNode?.nodeId ?? null;
    const pendingApprovalPreview = pendingGateNode?.approvalPreview ?? null;
    const keyCount = Number((db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys WHERE mission_id = ?").get(missionId) as { n: number })?.n ?? 0);
    const ledgerCount = Number((db.prepare("SELECT COUNT(*) AS n FROM side_effect_ledger WHERE mission_id = ?").get(missionId) as { n: number })?.n ?? 0);
    const loopCount = nodes.filter((n) => n.state === "loop_halted" || n.state === "replan_replaced").length;
    return {
      missionId: row.mission_id,
      title: row.title,
      goal: row.goal,
      state: row.state,
      elapsedVirtualMs: row.elapsed_virtual_ms,
      tokensUsed: row.tokens_used,
      lanCallsUsed: row.lan_calls_used,
      replanCount: row.replan_count,
      haltReason: row.halt_reason,
      violationDetail: row.violation_detail,
      envelope: {
        missionId: envelope.payload.missionId,
        keyId: envelope.keyId,
        canonicalSha256Prefix: envelope.canonicalSha256.slice(0, 16),
        signatureVerified,
        maxDurationMs: envelope.payload.maxDurationMs,
        maxTokens: envelope.payload.maxTokens,
        maxLanCalls: envelope.payload.maxLanCalls,
        maxRetriesPerNode: envelope.payload.maxRetriesPerNode,
        allowedWriteRoots: envelope.payload.allowedWriteRoots,
        thermalGameModeAutoPause: envelope.payload.thermalGameModeAutoPause,
        irreversibilitySuspendGates: envelope.payload.irreversibilitySuspendGates,
      },
      nodes,
      pendingApprovalNodeId: pendingGate,
      ...(pendingApprovalPreview ? { pendingApprovalPreview } : {}),
      idempotencyKeyCount: keyCount,
      sideEffectLedgerCount: ledgerCount,
      loopBreakerTriggerCount: loopCount,
      updatedAtMs: row.updated_at_ms,
    };
  }
}
