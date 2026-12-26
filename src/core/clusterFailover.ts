import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EncryptedStore } from "./encryptedStore.ts";
import { goes, textsIn, type Erased, type WordsKept } from "./wordsKept.ts";

/**
 * Roadmap v8 Phase `v8.2` Track 2 — Local-First Circuit-Breaker Failover Controller
 * (`src/core/clusterFailover.ts`).
 *
 * 1. **Encrypted `node:sqlite` checkpoints (`cluster-failover.enc`):** an in-memory `DatabaseSync`
 *    holds the exact live turn (prompt, partial output, token count) and every cluster-requested tool
 *    call (canonical-JSON args + SHA-256, MCP10 gate flags, status). It is `serialize()`d and sealed via
 *    `EncryptedStore` (AES-256-GCM) at turn start, after each tool call, and on failure; plaintext
 *    serialized bytes are zeroized immediately. `0` plaintext bytes on disk, `0` cold-boot writes.
 * 2. **Failover:** on mid-generation peer drop / TCP RST / stall / thermal throttle, aborts the cluster
 *    RPC, flushes + re-reads the checkpoint FROM THE SEALED FILE, verifies tool-call integrity (SHA-256)
 *    and the MCP10 dual gate (`policyContext` + `callerApproved`), and resumes on the local `9B`/`27B`
 *    executor. Interrupted tool calls are NEVER silently replayed (`interrupted_requires_reapproval`).
 * 3. **Kill Criterion #2 circuit breaker:** per-node rolling 1-hour failover + thermal-throttle events;
 *    `> 2` events in the window opens `quarantined_circuit_open`, which refuses routing until the user
 *    explicitly resets it after the cooldown.
 */

export const CLUSTER_FAILOVER_SEALED_FILE = "cluster-failover.enc" as const;
export const CIRCUIT_WINDOW_MS = 60 * 60 * 1_000;
/** Kill criterion: MORE than this many failover/thermal events inside one hour opens the circuit. */
export const CIRCUIT_MAX_EVENTS_PER_WINDOW = 2;
/** Request-sizing errors are NOT peer health failures and must never strike the circuit breaker. */
const NON_STRIKE_FAILURE_CODES = new Set<string>(["CONTEXT_LENGTH_EXCEEDED"]);
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 15 * 60 * 1_000;
export const FAILOVER_TARGET_MS = 2_000;
const MAX_RETAINED_TURNS = 200;
const EVENT_RETENTION_MS = 24 * 60 * 60 * 1_000;

export type NodeCircuitState = "closed" | "degraded" | "quarantined_circuit_open";
export type NodeEventKind = "failover" | "thermal_throttle";
export type ToolCheckpointStatus =
  | "in_flight"
  | "completed"
  | "blocked_by_gate"
  | "interrupted_requires_reapproval";

export type ClusterFailoverErrorCode =
  | "CHECKPOINT_STORE_LOCKED"
  | "CHECKPOINT_TAMPERED"
  | "CHECKPOINT_NOT_FOUND"
  | "CIRCUIT_COOLDOWN_ACTIVE"
  | "CIRCUIT_RESET_UNCONFIRMED"
  | "INVALID_INPUT";

export class ClusterFailoverError extends Error {
  readonly code: ClusterFailoverErrorCode;
  constructor(code: ClusterFailoverErrorCode, message: string) {
    super(message);
    this.name = "ClusterFailoverError";
    this.code = code;
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS turn_checkpoints (
  turn_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, node_id TEXT NOT NULL, model_id TEXT NOT NULL,
  prompt TEXT NOT NULL, partial_output TEXT NOT NULL, tokens_emitted INTEGER NOT NULL, status TEXT NOT NULL,
  executed_on TEXT NOT NULL, failure_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tool_checkpoints (
  turn_id TEXT NOT NULL, call_id TEXT NOT NULL, seq INTEGER NOT NULL, tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL, args_sha256 TEXT NOT NULL, status TEXT NOT NULL, policy_context INTEGER NOT NULL,
  caller_approved INTEGER NOT NULL, result_sha256 TEXT, PRIMARY KEY (turn_id, call_id));
CREATE TABLE IF NOT EXISTS node_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, kind TEXT NOT NULL, code TEXT NOT NULL,
  at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS node_circuits (
  node_id TEXT PRIMARY KEY, state TEXT NOT NULL, opened_at_ms INTEGER, reason TEXT,
  reset_count INTEGER NOT NULL DEFAULT 0, last_reset_at_ms INTEGER);
CREATE TABLE IF NOT EXISTS cluster_peers (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
  cert_pin_sha256 TEXT NOT NULL, backend TEXT NOT NULL, role TEXT NOT NULL,
  model_id TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
`;

/** Deterministic canonical JSON (sorted object keys) used for tool-call integrity hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export type ConfiguredClusterPeerBackend =
  | "llama-server"
  | "rpc-server"
  | "prima.cpp"
  | "mlx-distributed-byo"
  | "exo-external-byo";

export type ConfiguredClusterPeerRole = "primary" | "worker" | "standby";

export interface ConfiguredClusterPeer {
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly certPinSha256: string;
  readonly backend: ConfiguredClusterPeerBackend;
  readonly role: ConfiguredClusterPeerRole;
  readonly modelId?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface NodeCircuitHealth {
  readonly nodeId: string;
  readonly state: NodeCircuitState;
  readonly eventsLastHour: number;
  readonly failoversLastHour: number;
  readonly thermalEventsLastHour: number;
  readonly openedAtMs: number | null;
  readonly cooldownRemainingMs: number;
  readonly reason: string | null;
  readonly resetCount: number;
}

export interface ClusterToolCallRequest {
  readonly callId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

export interface RecoveredToolCall extends ClusterToolCallRequest {
  readonly seq: number;
  readonly status: ToolCheckpointStatus;
  readonly argsSha256: string;
  readonly policyContextPresent: boolean;
  readonly callerApproved: boolean;
  readonly integrityOk: boolean;
}

export interface RecoveredTurnCheckpoint {
  readonly turnId: string;
  readonly conversationId: string;
  readonly nodeId: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly partialOutput: string;
  readonly tokensEmitted: number;
  readonly status: string;
  readonly executedOn: string;
  readonly failureCode: string | null;
  readonly toolCalls: readonly RecoveredToolCall[];
}

export interface LocalResumeContext {
  readonly turnId: string;
  readonly prompt: string;
  readonly modelTier: "9b" | "27b";
  readonly partialOutput: string;
  readonly tokensEmitted: number;
  readonly completedToolCalls: readonly RecoveredToolCall[];
  readonly interruptedToolCalls: readonly RecoveredToolCall[];
}

export interface ClusterStreamCallbacks {
  onToken(text: string): void;
  onToolCall(call: ClusterToolCallRequest): void;
  onTelemetry(t: { gpuTempC: number; throttling: boolean }): void;
  readonly signal: AbortSignal;
}

export interface FailoverTurnInput {
  readonly turnId?: string;
  readonly conversationId: string;
  readonly nodeId: string;
  readonly modelId: string;
  readonly prompt: string;
  readonly localModelTier?: "9b" | "27b";
  readonly clusterStream: (cb: ClusterStreamCallbacks) => Promise<unknown>;
  readonly localGenerate: (ctx: LocalResumeContext) => Promise<string> | string;
  /** MCP10 host gate (policy verdict + approval). Absent gate = fail-closed block (never executes). */
  readonly toolGate?: (
    call: ClusterToolCallRequest,
  ) => Promise<{ approved: boolean; policyContextPresent: boolean }> | { approved: boolean; policyContextPresent: boolean };
  readonly executeTool?: (call: ClusterToolCallRequest) => Promise<unknown> | unknown;
  /** Classifies a cluster stream error into a failure code (default: `error.code` or `PEER_SOCKET_DROPPED`). */
  readonly classifyError?: (err: unknown) => string;
}

export interface FailoverTurnResult {
  readonly turnId: string;
  readonly executedOn: "cluster" | "local_fallback";
  readonly failoverTriggered: boolean;
  readonly routedLocalReason: "CIRCUIT_OPEN" | null;
  readonly failureCode: string | null;
  readonly failoverMs: number | null;
  readonly withinTarget: boolean;
  readonly content: string;
  readonly recoveredFromSealedCheckpoint: boolean;
  readonly recoveredTokens: number;
  readonly recoveredToolCalls: number;
  readonly corruptedToolCalls: number;
  readonly mcp10Violations: number;
  readonly interruptedToolCallsRequiringReapproval: number;
  readonly circuit: NodeCircuitHealth;
  readonly finishReason?: string | null;
}

export interface ClusterFailoverStatus {
  readonly sealedFile: typeof CLUSTER_FAILOVER_SEALED_FILE;
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly turnCount: number;
  readonly lastTurnId: string | null;
  readonly lastCheckpointAtMs: number | null;
  readonly lastRecoveredTurnId: string | null;
  readonly lastFailoverMs: number | null;
}

export interface ClusterFailoverControllerOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly now?: () => number;
  readonly cooldownMs?: number;
}

/** Local-first circuit-breaker failover controller backed by sealed in-memory `node:sqlite`. */
export class ClusterFailoverController {
  readonly sealedFilePath: string;
  private enc: EncryptedStore | null;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private db: DatabaseSync | null = null;
  private loaded = false;
  private lockGeneration = 0;
  private peersCache: ConfiguredClusterPeer[] | null = null;
  private queue: Promise<void> = Promise.resolve();
  private readonly circuitCache = new Map<string, NodeCircuitHealth>();
  private readonly recoveryStats = new Map<string, RecoveredTurnCheckpoint>();
  private lastCheckpointAtMs: number | null = null;
  private lastRecoveredTurnId: string | null = null;
  private lastFailoverMs: number | null = null;
  private lastFailoverSummary: {
    readonly turnId: string;
    readonly nodeId: string;
    readonly executedOn: "cluster" | "local_fallback";
    readonly failureCode: string | null;
    readonly failoverMs: number | null;
    readonly withinTarget: boolean;
    readonly recoveredTokens: number;
    readonly recoveredToolCalls: number;
    readonly corruptedToolCalls: number;
    readonly mcp10Violations: number;
    readonly interruptedToolCallsRequiringReapproval: number;
    readonly circuitState: NodeCircuitState;
  } | null = null;

  constructor(options: ClusterFailoverControllerOptions) {
    this.sealedFilePath = join(options.dataDir, CLUSTER_FAILOVER_SEALED_FILE);
    this.enc = options.encryptedStore ?? null;
    this.now = options.now ?? Date.now;
    this.cooldownMs = Math.max(0, Math.trunc(options.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS));
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      this.releaseLockedCaches();
    }
  }

  /** Drops the in-memory DB and circuit cache (vault/screen lock). The sealed file stays on disk. */
  releaseLockedCaches(): void {
    this.lockGeneration += 1;
    try {
      this.db?.close();
    } catch {
      // already closed
    }
    this.db = null;
    this.loaded = false;
    this.peersCache = null;
    this.circuitCache.clear();
    this.lastFailoverSummary = null;
  }

  getLastFailoverSummary() {
    return this.lastFailoverSummary;
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.queue.then(fn);
    this.queue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private requireEnc(): EncryptedStore {
    if (!this.enc) {
      throw new ClusterFailoverError(
        "CHECKPOINT_STORE_LOCKED",
        "Cluster failover checkpoints require an unlocked EncryptedStore.",
      );
    }
    return this.enc;
  }

  /** Unseals `cluster-failover.enc` into a fresh in-memory DB (throws `CHECKPOINT_TAMPERED` on tamper). */
  private async readSealedDb(): Promise<DatabaseSync | null> {
    const enc = this.requireEnc();
    let plain: Buffer;
    try {
      plain = await enc.readEncrypted(CLUSTER_FAILOVER_SEALED_FILE);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new ClusterFailoverError(
        "CHECKPOINT_TAMPERED",
        `Refused ${CLUSTER_FAILOVER_SEALED_FILE}: authenticated decryption failed (tampered or wrong key).`,
      );
    }
    try {
      const db = new DatabaseSync(":memory:");
      db.deserialize(new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength));
      db.exec(SCHEMA_SQL);
      return db;
    } finally {
      plain.fill(0);
    }
  }

  /** Loads (or lazily creates in memory) the checkpoint DB. Never writes to disk by itself. */
  async load(): Promise<void> {
    if (this.db && this.loaded) return;
    const fromDisk = await this.readSealedDb();
    const db = fromDisk ?? new DatabaseSync(":memory:");
    if (!fromDisk) db.exec(SCHEMA_SQL);
    this.releaseLockedCaches();
    this.db = db;
    this.loaded = true;
    this.refreshCircuitCache();
    this.refreshPeersCache();
  }

  private refreshPeersCache(): void {
    if (!this.db || !this.loaded) {
      this.peersCache = null;
      return;
    }
    try {
      const rows = this.db
        .prepare("SELECT * FROM cluster_peers ORDER BY created_at_ms ASC, id ASC")
        .all() as Record<string, string | number | null>[];
      this.peersCache = rows.map((r) => this.rowToPeer(r));
    } catch {
      this.peersCache = null;
    }
  }

  /**
   * Warms the in-memory peer/circuit cache from `cluster-failover.enc` ONLY when already
   * persisted on disk and unlocked (zero cold-boot writes).
   */
  async warmPeersCache(): Promise<ConfiguredClusterPeer[]> {
    if (!this.enc) return [];
    if (!this.loaded && !existsSync(this.sealedFilePath)) {
      return [];
    }
    try {
      await this.load();
      return this.peersCache ? [...this.peersCache] : [];
    } catch {
      return [];
    }
  }

  /** Synchronously returns the first routable configured cluster peer, or null if unloaded/none. */
  peekRoutablePeerSync(): ConfiguredClusterPeer | null {
    if (!this.enc || !this.loaded || !this.peersCache) return null;
    return this.peersCache.find((peer) => this.isNodeRoutable(peer.id)) ?? null;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new ClusterFailoverError("CHECKPOINT_STORE_LOCKED", "Checkpoint DB not loaded.");
    return this.db;
  }

  private async persist(): Promise<void> {
    if (!this.db || !this.loaded || !this.enc) return;
    const db = this.db;
    const enc = this.enc;
    const gen = this.lockGeneration;
    let serialized: Uint8Array;
    try {
      serialized = db.serialize();
    } catch {
      // DB was closed concurrently (e.g. screen lock calling releaseLockedCaches()).
      return;
    }
    try {
      if (this.lockGeneration !== gen || this.enc !== enc) return;
      await enc.writeEncrypted(
        CLUSTER_FAILOVER_SEALED_FILE,
        Buffer.from(serialized.buffer, serialized.byteOffset, serialized.byteLength),
      );
      this.lastCheckpointAtMs = this.now();
    } finally {
      serialized.fill(0);
    }
  }

  private persistSerialized(): Promise<void> {
    return this.serialized(() => this.persist());
  }

  /** The questions, half-written answers and tool calls kept to go on after a failover. */
  readonly words: WordsKept = {
    find: async (erased) => (await this.turnsHolding(erased)).map(({ words }) => words.join(" ")),
    drop: (erased) =>
      this.serialized(async () => {
        const turns = await this.turnsHolding(erased);
        if (turns.length === 0 && !this.erasedUnsaved) return { dropped: 0 };
        const db = this.requireDb();
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const { id } of turns) {
            db.prepare("DELETE FROM tool_checkpoints WHERE turn_id = ?").run(id);
            db.prepare("DELETE FROM turn_checkpoints WHERE turn_id = ?").run(id);
            this.recoveryStats.delete(id);
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        // The whole database is what is sealed, and a deleted row stays in its free pages.
        db.exec("VACUUM");
        this.erasedUnsaved = true;
        await this.persist();
        this.erasedUnsaved = false;
        return { dropped: turns.length };
      }),
  };
  private erasedUnsaved = false;

  private async turnsHolding(erased: Erased): Promise<{ id: string; words: string[] }[]> {
    if (!this.enc || (!this.loaded && !existsSync(this.sealedFilePath))) return [];
    await this.load();
    const db = this.requireDb();
    const rows = db
      .prepare("SELECT turn_id, prompt, partial_output, created_at FROM turn_checkpoints")
      .all() as { turn_id: string; prompt: string; partial_output: string; created_at: number }[];
    const calls = db.prepare("SELECT tool_name, args_json FROM tool_checkpoints WHERE turn_id = ?");
    return rows.flatMap((row) => {
      const made = calls.all(row.turn_id) as { tool_name: string; args_json: string }[];
      const words = [
        row.prompt,
        row.partial_output,
        ...made.flatMap((call) => textsIn(JSON.parse(call.args_json))),
      ];
      const tools = made.map((call) => call.tool_name);
      return goes(erased, words, row.created_at, tools) ? [{ id: row.turn_id, words }] : [];
    });
  }

  // ─── Circuit breaker ───────────────────────────────────────────────────────

  private computeHealth(nodeId: string): NodeCircuitHealth {
    const db = this.requireDb();
    const since = this.now() - CIRCUIT_WINDOW_MS;
    const rows = db
      .prepare("SELECT kind, COUNT(*) AS n FROM node_events WHERE node_id = ? AND at_ms > ? GROUP BY kind")
      .all(nodeId, since) as { kind: string; n: number }[];
    const failovers = Number(rows.find((r) => r.kind === "failover")?.n ?? 0);
    const thermal = Number(rows.find((r) => r.kind === "thermal_throttle")?.n ?? 0);
    const circuit = db
      .prepare("SELECT state, opened_at_ms, reason, reset_count FROM node_circuits WHERE node_id = ?")
      .get(nodeId) as { state: string; opened_at_ms: number | null; reason: string | null; reset_count: number } | undefined;
    const open = circuit?.state === "quarantined_circuit_open";
    const openedAt = open ? Number(circuit?.opened_at_ms ?? 0) : null;
    const events = failovers + thermal;
    return {
      nodeId,
      state: open ? "quarantined_circuit_open" : events > 0 ? "degraded" : "closed",
      eventsLastHour: events,
      failoversLastHour: failovers,
      thermalEventsLastHour: thermal,
      openedAtMs: openedAt,
      cooldownRemainingMs: open && openedAt !== null ? Math.max(0, openedAt + this.cooldownMs - this.now()) : 0,
      reason: open ? (circuit?.reason ?? null) : null,
      resetCount: Number(circuit?.reset_count ?? 0),
    };
  }

  private refreshCircuitCache(): void {
    const db = this.requireDb();
    const ids = new Set<string>();
    for (const r of db.prepare("SELECT DISTINCT node_id FROM node_events").all() as { node_id: string }[]) ids.add(r.node_id);
    for (const r of db.prepare("SELECT node_id FROM node_circuits").all() as { node_id: string }[]) ids.add(r.node_id);
    this.circuitCache.clear();
    for (const id of ids) this.circuitCache.set(id, this.computeHealth(id));
  }

  /** Synchronous routing gate: `false` while the node's circuit is open (fail-closed when locked). */
  isNodeRoutable(nodeId: string): boolean {
    if (!this.loaded) return false; // fail-closed until the sealed circuit state is loaded
    return this.circuitCache.get(nodeId)?.state !== "quarantined_circuit_open";
  }

  async getNodeHealth(nodeId: string): Promise<NodeCircuitHealth> {
    await this.load();
    return this.computeHealth(nodeId);
  }

  /** All nodes with any recorded events or circuit rows. */
  async listNodeHealth(): Promise<NodeCircuitHealth[]> {
    await this.load();
    this.refreshCircuitCache();
    return [...this.circuitCache.values()];
  }

  /** Records a failover / thermal event and opens the circuit on the 3rd event within one hour. */
  async recordNodeEvent(nodeId: string, kind: NodeEventKind, code: string): Promise<NodeCircuitHealth> {
    await this.load();
    const db = this.requireDb();
    const at = this.now();
    db.prepare("INSERT INTO node_events (node_id, kind, code, at_ms) VALUES (?, ?, ?, ?)").run(
      nodeId.slice(0, 128),
      kind,
      code.slice(0, 64),
      at,
    );
    db.prepare("DELETE FROM node_events WHERE at_ms < ?").run(at - EVENT_RETENTION_MS);
    let health = this.computeHealth(nodeId);
    if (health.state !== "quarantined_circuit_open" && health.eventsLastHour > CIRCUIT_MAX_EVENTS_PER_WINDOW) {
      const reason = `${health.eventsLastHour} failover/thermal events within 1 hour (> ${CIRCUIT_MAX_EVENTS_PER_WINDOW}); last=${code}`;
      db.prepare(
        `INSERT INTO node_circuits (node_id, state, opened_at_ms, reason, reset_count) VALUES (?, 'quarantined_circuit_open', ?, ?, 0)
         ON CONFLICT(node_id) DO UPDATE SET state = 'quarantined_circuit_open', opened_at_ms = excluded.opened_at_ms, reason = excluded.reason`,
      ).run(nodeId, at, reason);
      health = this.computeHealth(nodeId);
    }
    this.circuitCache.set(nodeId, health);
    await this.persistSerialized();
    return health;
  }

  /** Explicit user reset of an open circuit, refused until the cooldown has elapsed. */
  async resetNodeCircuit(nodeId: string, options: { userConfirmed: boolean }): Promise<NodeCircuitHealth> {
    if (options.userConfirmed !== true) {
      throw new ClusterFailoverError("CIRCUIT_RESET_UNCONFIRMED", "Circuit reset requires explicit user confirmation.");
    }
    await this.load();
    const before = this.computeHealth(nodeId);
    if (before.state === "quarantined_circuit_open" && before.cooldownRemainingMs > 0) {
      throw new ClusterFailoverError(
        "CIRCUIT_COOLDOWN_ACTIVE",
        `Refused reset of "${nodeId}": cooldown active for another ${Math.ceil(before.cooldownRemainingMs / 1_000)} s.`,
      );
    }
    const db = this.requireDb();
    const at = this.now();
    db.prepare(
      `INSERT INTO node_circuits (node_id, state, opened_at_ms, reason, reset_count, last_reset_at_ms) VALUES (?, 'closed', NULL, NULL, 1, ?)
       ON CONFLICT(node_id) DO UPDATE SET state = 'closed', opened_at_ms = NULL, reason = NULL,
         reset_count = node_circuits.reset_count + 1, last_reset_at_ms = excluded.last_reset_at_ms`,
    ).run(nodeId, at);
    // Clear the window so the node gets a fresh 1-hour budget after an explicit reset.
    db.prepare("DELETE FROM node_events WHERE node_id = ?").run(nodeId);
    const health = this.computeHealth(nodeId);
    this.circuitCache.set(nodeId, health);
    await this.persistSerialized();
    return health;
  }

  // ─── Persisted Configured LAN Cluster Peers (sealed in cluster-failover.enc) ─

  private rowToPeer(row: Record<string, string | number | null>): ConfiguredClusterPeer {
    return {
      id: String(row["id"]),
      label: String(row["label"]),
      host: String(row["host"]),
      port: Number(row["port"]),
      certPinSha256: String(row["cert_pin_sha256"]),
      backend: String(row["backend"]) as ConfiguredClusterPeerBackend,
      role: String(row["role"]) as ConfiguredClusterPeerRole,
      ...(typeof row["model_id"] === "string" && row["model_id"].trim() ? { modelId: row["model_id"].trim() } : {}),
      createdAtMs: Number(row["created_at_ms"]),
      updatedAtMs: Number(row["updated_at_ms"]),
    };
  }

  /** Lists all user-configured pinned LAN cluster peers persisted in `cluster-failover.enc`. */
  async listConfiguredPeers(): Promise<ConfiguredClusterPeer[]> {
    await this.load();
    this.refreshPeersCache();
    return this.peersCache ? [...this.peersCache] : [];
  }

  async getConfiguredPeer(peerId: string): Promise<ConfiguredClusterPeer | null> {
    await this.load();
    const db = this.requireDb();
    const row = db
      .prepare("SELECT * FROM cluster_peers WHERE id = ?")
      .get(peerId) as Record<string, string | number | null> | undefined;
    return row ? this.rowToPeer(row) : null;
  }

  /** Persists a validated pinned LAN cluster peer inside encrypted `cluster-failover.enc`. */
  async upsertConfiguredPeer(input: {
    id: string;
    label: string;
    host: string;
    port: number;
    certPinSha256: string;
    backend: ConfiguredClusterPeerBackend;
    role: ConfiguredClusterPeerRole;
    modelId?: string;
  }): Promise<ConfiguredClusterPeer> {
    await this.load();
    const db = this.requireDb();
    const ts = this.now();
    const existing = db.prepare("SELECT created_at_ms FROM cluster_peers WHERE id = ?").get(input.id) as
      | { created_at_ms: number }
      | undefined;
    const createdAt = existing ? Number(existing.created_at_ms) : ts;
    db.prepare(
      `INSERT INTO cluster_peers (id, label, host, port, cert_pin_sha256, backend, role, model_id, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label, host = excluded.host, port = excluded.port,
         cert_pin_sha256 = excluded.cert_pin_sha256, backend = excluded.backend,
         role = excluded.role, model_id = excluded.model_id, updated_at_ms = excluded.updated_at_ms`,
    ).run(
      input.id.slice(0, 64),
      input.label.slice(0, 80),
      input.host.slice(0, 128),
      Math.trunc(input.port),
      input.certPinSha256.toLowerCase(),
      input.backend,
      input.role,
      input.modelId ? input.modelId.trim().slice(0, 128) : null,
      createdAt,
      ts,
    );
    this.refreshPeersCache();
    await this.persistSerialized();
    return {
      id: input.id.slice(0, 64),
      label: input.label.slice(0, 80),
      host: input.host.slice(0, 128),
      port: Math.trunc(input.port),
      certPinSha256: input.certPinSha256.toLowerCase(),
      backend: input.backend,
      role: input.role,
      ...(input.modelId?.trim() ? { modelId: input.modelId.trim().slice(0, 128) } : {}),
      createdAtMs: createdAt,
      updatedAtMs: ts,
    };
  }

  /** Removes a configured peer from `cluster-failover.enc`. */
  async removeConfiguredPeer(peerId: string): Promise<boolean> {
    await this.load();
    const db = this.requireDb();
    const res = db.prepare("DELETE FROM cluster_peers WHERE id = ?").run(peerId);
    const removed = Number(res.changes ?? 0) > 0;
    if (removed) {
      this.refreshPeersCache();
      await this.persistSerialized();
    }
    return removed;
  }

  // ─── Checkpoints ───────────────────────────────────────────────────────────

  /** Reads a turn checkpoint strictly FROM THE SEALED FILE (fresh unseal + deserialize). */
  async readCheckpointFromSealedFile(turnId: string): Promise<RecoveredTurnCheckpoint> {
    const db = await this.readSealedDb();
    if (!db) throw new ClusterFailoverError("CHECKPOINT_NOT_FOUND", `No ${CLUSTER_FAILOVER_SEALED_FILE} on disk.`);
    try {
      const turn = db.prepare("SELECT * FROM turn_checkpoints WHERE turn_id = ?").get(turnId) as
        | Record<string, string | number | null>
        | undefined;
      if (!turn) throw new ClusterFailoverError("CHECKPOINT_NOT_FOUND", `Turn "${turnId}" not checkpointed.`);
      const tools = db
        .prepare("SELECT * FROM tool_checkpoints WHERE turn_id = ? ORDER BY seq ASC")
        .all(turnId) as Record<string, string | number | null>[];
      return {
        turnId,
        conversationId: String(turn["conversation_id"]),
        nodeId: String(turn["node_id"]),
        modelId: String(turn["model_id"]),
        prompt: String(turn["prompt"]),
        partialOutput: String(turn["partial_output"]),
        tokensEmitted: Number(turn["tokens_emitted"]),
        status: String(turn["status"]),
        executedOn: String(turn["executed_on"]),
        failureCode: turn["failure_code"] === null ? null : String(turn["failure_code"]),
        toolCalls: tools.map((t) => {
          const argsJson = String(t["args_json"]);
          let args: Record<string, unknown> = {};
          let parsedOk = true;
          try {
            const parsed = JSON.parse(argsJson) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
            else parsedOk = false;
          } catch {
            parsedOk = false;
          }
          const argsSha256 = String(t["args_sha256"]);
          return {
            callId: String(t["call_id"]),
            toolName: String(t["tool_name"]),
            args,
            seq: Number(t["seq"]),
            status: String(t["status"]) as ToolCheckpointStatus,
            argsSha256,
            policyContextPresent: Number(t["policy_context"]) === 1,
            callerApproved: Number(t["caller_approved"]) === 1,
            integrityOk: parsedOk && sha256Hex(canonicalJson(args)) === argsSha256 && canonicalJson(args) === argsJson,
          };
        }),
      };
    } finally {
      db.close();
    }
  }

  async getStatus(): Promise<ClusterFailoverStatus> {
    const persisted = existsSync(this.sealedFilePath);
    let turnCount = 0;
    let lastTurnId: string | null = null;
    if (this.db && this.loaded) {
      turnCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM turn_checkpoints").get() as { n: number }).n);
      const last = this.db.prepare("SELECT turn_id FROM turn_checkpoints ORDER BY updated_at DESC LIMIT 1").get() as
        | { turn_id: string }
        | undefined;
      lastTurnId = last?.turn_id ?? null;
    }
    return {
      sealedFile: CLUSTER_FAILOVER_SEALED_FILE,
      persisted,
      sealedBytes: persisted ? statSync(this.sealedFilePath).size : 0,
      turnCount,
      lastTurnId,
      lastCheckpointAtMs: this.lastCheckpointAtMs,
      lastRecoveredTurnId: this.lastRecoveredTurnId,
      lastFailoverMs: this.lastFailoverMs,
    };
  }

  /**
   * Runs one turn on a cluster node with exact-state SQLite checkpointing and `< 2 s` local failover.
   * Routing to a `quarantined_circuit_open` node is refused up front (runs locally instead).
   */
  async runTurnWithFailover(input: FailoverTurnInput): Promise<FailoverTurnResult> {
    if (!input || typeof input.prompt !== "string" || typeof input.nodeId !== "string" || !input.nodeId) {
      throw new ClusterFailoverError("INVALID_INPUT", "runTurnWithFailover requires nodeId and prompt.");
    }
    await this.load();
    const db = this.requireDb();
    const turnGen = this.lockGeneration;
    const turnId = input.turnId?.trim() || `turn-${randomUUID().slice(0, 12)}`;
    const tier = input.localModelTier ?? "9b";
    const created = this.now();
    const dbUsable = (): boolean => this.db === db && this.loaded && this.lockGeneration === turnGen;
    const safeDbRun = (fn: () => void): void => {
      if (!dbUsable()) return;
      try {
        fn();
      } catch {
        // Ignore DB-closed races if screen/vault lock closed SQLite mid-turn.
      }
    };
    const inMemoryTools = new Map<string, RecoveredToolCall>();
    const seenToolIds = new Set<string>();
    const seenToolKeys = new Set<string>();
    const buildInMemoryRecovery = (status: string, executedOn: string, failureCode: string | null): RecoveredTurnCheckpoint => ({
      turnId,
      conversationId: input.conversationId.slice(0, 128),
      nodeId: input.nodeId,
      modelId: input.modelId.slice(0, 128),
      prompt: input.prompt,
      partialOutput: partial,
      tokensEmitted: tokens,
      status,
      executedOn,
      failureCode,
      toolCalls: [...inMemoryTools.values()].sort((a, b) => a.seq - b.seq),
    });

    db.prepare(
      `INSERT OR REPLACE INTO turn_checkpoints (turn_id, conversation_id, node_id, model_id, prompt, partial_output,
        tokens_emitted, status, executed_on, failure_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '', 0, 'cluster_streaming', 'cluster', NULL, ?, ?)`,
    ).run(turnId, input.conversationId.slice(0, 128), input.nodeId, input.modelId.slice(0, 128), input.prompt, created, created);
    this.pruneTurns();

    let partial = "";
    let tokens = 0;

    if (!this.isNodeRoutable(input.nodeId)) {
      const content = await this.finishLocal(
        turnId,
        input,
        tier,
        "CIRCUIT_OPEN",
        null,
        dbUsable,
        () => buildInMemoryRecovery("failed_over", "local_fallback", "CIRCUIT_OPEN"),
      );
      return this.buildResult(
        turnId,
        input.nodeId,
        "local_fallback",
        false,
        "CIRCUIT_OPEN",
        "CIRCUIT_OPEN",
        null,
        content,
        null,
        undefined,
        dbUsable() ? db : null,
        [...inMemoryTools.values()],
      );
    }
    await this.persistSerialized();

    const controller = new AbortController();
    let seq = 0;
    let thermalTripped = false;
    let toolQueue: Promise<void> = Promise.resolve();
    const updTurn = db.prepare("UPDATE turn_checkpoints SET partial_output = ?, tokens_emitted = ?, updated_at = ? WHERE turn_id = ?");
    const insTool = db.prepare(
      `INSERT OR REPLACE INTO tool_checkpoints (turn_id, call_id, seq, tool_name, args_json, args_sha256, status,
        policy_context, caller_approved, result_sha256) VALUES (?, ?, ?, ?, ?, ?, 'in_flight', 0, 0, NULL)`,
    );
    const setTool = db.prepare(
      "UPDATE tool_checkpoints SET status = ?, policy_context = ?, caller_approved = ?, result_sha256 = ? WHERE turn_id = ? AND call_id = ?",
    );

    const callbacks: ClusterStreamCallbacks = {
      signal: controller.signal,
      onToken: (text) => {
        if (controller.signal.aborted) return;
        partial += text;
        tokens += 1;
        safeDbRun(() => {
          updTurn.run(partial, tokens, this.now(), turnId); // exact in-memory state, every token
        });
      },
      onTelemetry: (t) => {
        if (t.throttling && !controller.signal.aborted) {
          thermalTripped = true;
          controller.abort();
        }
      },
      onToolCall: (call) => {
        if (controller.signal.aborted) return;
        const argsJson = canonicalJson(call.args);
        const argsSha256 = sha256Hex(argsJson);
        const callId = call.callId.slice(0, 128);
        const dedupKey = `${call.toolName.slice(0, 128)}:${argsSha256}`;
        if (seenToolIds.has(callId) || seenToolKeys.has(dedupKey)) return;
        seenToolIds.add(callId);
        seenToolKeys.add(dedupKey);
        const currentSeq = seq;
        seq += 1;
        inMemoryTools.set(callId, {
          callId,
          toolName: call.toolName.slice(0, 128),
          args: call.args,
          seq: currentSeq,
          status: "in_flight",
          argsSha256,
          policyContextPresent: false,
          callerApproved: false,
          integrityOk: true,
        });
        safeDbRun(() => {
          insTool.run(turnId, callId, currentSeq, call.toolName.slice(0, 128), argsJson, argsSha256);
        });
        toolQueue = toolQueue.then(async () => {
          const gate = input.toolGate ? await input.toolGate(call) : { approved: false, policyContextPresent: false };
          if (controller.signal.aborted) return; // never execute after the turn was cut over
          if (gate.approved && gate.policyContextPresent) {
            const result = input.executeTool ? await input.executeTool(call) : null;
            const prev = inMemoryTools.get(callId);
            if (prev) {
              inMemoryTools.set(callId, {
                ...prev,
                status: "completed",
                policyContextPresent: true,
                callerApproved: true,
              });
            }
            safeDbRun(() => {
              setTool.run("completed", 1, 1, sha256Hex(canonicalJson(result)), turnId, callId);
            });
          } else {
            const prev = inMemoryTools.get(callId);
            if (prev) {
              inMemoryTools.set(callId, {
                ...prev,
                status: "blocked_by_gate",
                policyContextPresent: gate.policyContextPresent,
                callerApproved: gate.approved,
              });
            }
            safeDbRun(() => {
              setTool.run("blocked_by_gate", gate.policyContextPresent ? 1 : 0, gate.approved ? 1 : 0, null, turnId, callId);
            });
          }
          if (dbUsable()) {
            await this.persistSerialized().catch(() => undefined);
          }
        });
      },
    };

    let failure: unknown = null;
    let clusterFinishReason: string | null = null;
    try {
      const streamRes = await input.clusterStream(callbacks);
      if (
        streamRes &&
        typeof streamRes === "object" &&
        "finishReason" in streamRes &&
        typeof (streamRes as { finishReason?: unknown }).finishReason === "string"
      ) {
        clusterFinishReason = (streamRes as { finishReason: string }).finishReason;
      }
      if (thermalTripped) failure = Object.assign(new Error("Peer reported thermal throttling."), { code: "THERMAL_THROTTLE" });
    } catch (err) {
      failure = thermalTripped ? Object.assign(new Error("Peer reported thermal throttling."), { code: "THERMAL_THROTTLE" }) : err;
    }

    if (!failure) {
      await toolQueue.catch(() => undefined);
      safeDbRun(() => {
        db.prepare("UPDATE turn_checkpoints SET status = 'completed', updated_at = ? WHERE turn_id = ?").run(this.now(), turnId);
      });
      if (dbUsable()) {
        await this.persistSerialized().catch(() => undefined);
      }
      return this.buildResult(
        turnId,
        input.nodeId,
        "cluster",
        false,
        null,
        null,
        null,
        partial,
        null,
        clusterFinishReason,
        dbUsable() ? db : null,
        [...inMemoryTools.values()],
      );
    }

    // ── Failover path: abort → flush exact state → re-read sealed checkpoint (or in-memory if locked) → resume locally ──
    const failStarted = performance.now();
    controller.abort();
    await toolQueue.catch(() => undefined);
    const code = thermalTripped
      ? "THERMAL_THROTTLE"
      : (input.classifyError?.(failure) ?? String((failure as { code?: unknown }).code ?? "PEER_SOCKET_DROPPED"));
    for (const [id, entry] of inMemoryTools.entries()) {
      if (entry.status === "in_flight") {
        inMemoryTools.set(id, { ...entry, status: "interrupted_requires_reapproval" });
      }
    }
    safeDbRun(() => {
      db.prepare(
        "UPDATE tool_checkpoints SET status = 'interrupted_requires_reapproval' WHERE turn_id = ? AND status = 'in_flight'",
      ).run(turnId);
      db.prepare("UPDATE turn_checkpoints SET status = 'failed_over', failure_code = ?, updated_at = ? WHERE turn_id = ?").run(
        code.slice(0, 64),
        this.now(),
        turnId,
      );
    });
    if (dbUsable()) {
      await this.persistSerialized().catch(() => undefined);
    }
    const content = await this.finishLocal(
      turnId,
      input,
      tier,
      code,
      failStarted,
      dbUsable,
      () => buildInMemoryRecovery("failed_over", "local_fallback", code.slice(0, 64)),
    );
    const recoveredFromSealed = dbUsable() && this.enc !== null;
    if (dbUsable() && !NON_STRIKE_FAILURE_CODES.has(code)) {
      await this.recordNodeEvent(input.nodeId, thermalTripped ? "thermal_throttle" : "failover", code).catch(() => undefined);
    }
    return this.buildResult(
      turnId,
      input.nodeId,
      "local_fallback",
      true,
      null,
      code,
      this.lastFailoverMs,
      content,
      recoveredFromSealed,
      undefined,
      dbUsable() ? db : null,
      [...inMemoryTools.values()],
    );
  }

  private async finishLocal(
    turnId: string,
    input: FailoverTurnInput,
    tier: "9b" | "27b",
    code: string,
    failStarted: number | null,
    dbUsable: () => boolean,
    fallbackRecovery: () => RecoveredTurnCheckpoint,
  ): Promise<string> {
    if (failStarted === null && dbUsable()) {
      await this.persistSerialized().catch(() => undefined);
    }
    let recovered: RecoveredTurnCheckpoint;
    if (dbUsable() && this.enc !== null) {
      try {
        recovered = await this.readCheckpointFromSealedFile(turnId);
      } catch {
        recovered = fallbackRecovery();
      }
    } else {
      recovered = fallbackRecovery();
    }
    this.lastRecoveredTurnId = turnId;
    this.recoveryStats.set(turnId, recovered);
    const continuation = await input.localGenerate({
      turnId,
      prompt: recovered.prompt,
      modelTier: tier,
      partialOutput: recovered.partialOutput,
      tokensEmitted: recovered.tokensEmitted,
      completedToolCalls: recovered.toolCalls.filter((t) => t.status === "completed" && t.integrityOk),
      interruptedToolCalls: recovered.toolCalls.filter((t) => t.status === "interrupted_requires_reapproval"),
    });
    const content = `${recovered.partialOutput}${continuation}`;
    if (failStarted !== null) this.lastFailoverMs = Number((performance.now() - failStarted).toFixed(2));
    if (dbUsable() && this.db) {
      try {
        this.db.prepare(
          "UPDATE turn_checkpoints SET partial_output = ?, status = 'completed', executed_on = 'local_fallback', failure_code = ?, updated_at = ? WHERE turn_id = ?",
        ).run(content, code.slice(0, 64), this.now(), turnId);
        await this.persistSerialized().catch(() => undefined);
      } catch {
        // DB closed concurrently (e.g. screen lock).
      }
    }
    return content;
  }

  private buildResult(
    turnId: string,
    fallbackNodeId: string,
    executedOn: "cluster" | "local_fallback",
    failoverTriggered: boolean,
    routedLocalReason: "CIRCUIT_OPEN" | null,
    failureCode: string | null,
    failoverMs: number | null,
    content: string,
    recoveredFromSealed: boolean | null,
    finishReason?: string | null,
    activeDb?: DatabaseSync | null,
    memoryTools: readonly RecoveredToolCall[] = [],
  ): FailoverTurnResult {
    const recovered = this.recoveryStats.get(turnId);
    this.recoveryStats.delete(turnId);
    let nodeId = fallbackNodeId;
    let tools: { tool_name: string; status: string; policy_context: number; caller_approved: number }[] = [];
    let circuit: NodeCircuitHealth | null = null;
    if (activeDb) {
      try {
        tools = activeDb
          .prepare("SELECT tool_name, status, policy_context, caller_approved FROM tool_checkpoints WHERE turn_id = ?")
          .all(turnId) as {
          tool_name: string;
          status: string;
          policy_context: number;
          caller_approved: number;
        }[];
        const row = activeDb.prepare("SELECT node_id FROM turn_checkpoints WHERE turn_id = ?").get(turnId) as
          | { node_id: string }
          | undefined;
        if (row?.node_id) nodeId = String(row.node_id);
        circuit = this.computeHealth(nodeId);
      } catch {
        circuit = null;
      }
    }
    if (!circuit) {
      tools = memoryTools.map((t) => ({
        tool_name: t.toolName,
        status: t.status,
        policy_context: t.policyContextPresent ? 1 : 0,
        caller_approved: t.callerApproved ? 1 : 0,
      }));
      circuit = this.circuitCache.get(nodeId) ?? {
        nodeId,
        state: "closed",
        eventsLastHour: 0,
        failoversLastHour: 0,
        thermalEventsLastHour: 0,
        openedAtMs: null,
        cooldownRemainingMs: 0,
        reason: null,
        resetCount: 0,
      };
    }
    const mcp10Violations = tools.filter(
      (t) => t.status === "completed" && !(Number(t.policy_context) === 1 && Number(t.caller_approved) === 1),
    ).length;
    const res: FailoverTurnResult = {
      turnId,
      executedOn,
      failoverTriggered,
      routedLocalReason,
      failureCode,
      failoverMs,
      withinTarget: failoverMs === null || failoverMs < FAILOVER_TARGET_MS,
      content,
      recoveredFromSealedCheckpoint: recoveredFromSealed === true && recovered !== undefined,
      recoveredTokens: recovered?.tokensEmitted ?? 0,
      recoveredToolCalls: recovered?.toolCalls.length ?? 0,
      corruptedToolCalls: recovered ? recovered.toolCalls.filter((t) => !t.integrityOk).length : 0,
      mcp10Violations,
      interruptedToolCallsRequiringReapproval: tools.filter((t) => t.status === "interrupted_requires_reapproval").length,
      circuit,
      ...(finishReason ? { finishReason } : {}),
    };
    if (failoverTriggered || routedLocalReason !== null) {
      this.lastFailoverSummary = {
        turnId: res.turnId,
        nodeId,
        executedOn: res.executedOn,
        failureCode: res.failureCode,
        failoverMs: res.failoverMs,
        withinTarget: res.withinTarget,
        recoveredTokens: res.recoveredTokens,
        recoveredToolCalls: res.recoveredToolCalls,
        corruptedToolCalls: res.corruptedToolCalls,
        mcp10Violations: res.mcp10Violations,
        interruptedToolCallsRequiringReapproval: res.interruptedToolCallsRequiringReapproval,
        circuitState: res.circuit.state,
      };
    }
    return res;
  }

  private pruneTurns(): void {
    const db = this.requireDb();
    const stale = db
      .prepare("SELECT turn_id FROM turn_checkpoints ORDER BY updated_at DESC LIMIT -1 OFFSET ?")
      .all(MAX_RETAINED_TURNS) as { turn_id: string }[];
    for (const r of stale) {
      db.prepare("DELETE FROM tool_checkpoints WHERE turn_id = ?").run(r.turn_id);
      db.prepare("DELETE FROM turn_checkpoints WHERE turn_id = ?").run(r.turn_id);
    }
  }
}
