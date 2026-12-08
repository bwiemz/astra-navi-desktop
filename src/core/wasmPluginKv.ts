import { createHash } from "node:crypto";
import { join } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { ASTRA_WASM_PROTOCOL_VERSION } from "../shared/wasmPluginSandbox.ts";

/**
 * Sealed per-plugin Key-Value Store for WebAssembly plugins (`T-3b`).
 *
 * Security & privacy invariants:
 * - Manifest-permission-gated (`"kv"` scope — fail-closed when undeclared).
 * - Persists strictly via `EncryptedStore` + `SealedDocument` (`writeFileDurably` atomic
 *   flush/rename, AES-256-GCM authenticated ciphertext bound to the per-plugin filename).
 *   Zero plain `fs.writeFileSync` and zero plaintext fallback on disk: fails closed when
 *   no `EncryptedStore` is configured.
 * - Scoped per canonical `pluginId` via domain-separated SHA-256 filename + authenticated
 *   `pluginId` payload binding (prevents cross-plugin collisions, swaps, or path traversal).
 * - Top-level `wasm-plugin-kv.<32hex>.enc` in `EncryptedStore.dataDir` so `rotateKey()`
 *   re-seals plugin KV files automatically and `profileBackup.ts` can include them cleanly.
 */

export const WASM_PLUGIN_KV_DIR = "wasm-plugin-kv";
export const WASM_PLUGIN_KV_FILE_PREFIX = "wasm-plugin-kv.";
export const WASM_PLUGIN_KV_FILE_PATTERN = /^wasm-plugin-kv\.[0-9a-f]{32}\.enc$/;

export const WASM_KV_MAX_KEY_LENGTH = 128;
export const WASM_KV_MAX_VALUE_BYTES = 16 * 1024; // 16 KiB per value
export const WASM_KV_MAX_KEYS = 256;
export const WASM_KV_MAX_TOTAL_BYTES = 256 * 1024; // 256 KiB total per plugin
export const WASM_KV_MAX_OPS_PER_RUN = 64;

const CANONICAL_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const VALID_KV_KEY_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const FORBIDDEN_KV_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Validates and normalizes a plugin ID for per-plugin KV isolation.
 * Rejects empty IDs, uppercase/non-canonical chars, path separators, colons, `..`, and NUL.
 */
export function canonicalizeWasmPluginId(rawPluginId: string): string {
  const trimmed = String(rawPluginId ?? "").trim();
  if (
    !CANONICAL_PLUGIN_ID_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`Invalid pluginId for WASM KV store: "${withoutSecrets(trimmed.slice(0, 64))}".`);
  }
  return trimmed;
}

/**
 * Deterministic, collision-resistant sealed filename in `EncryptedStore.dataDir` for a
 * canonical `pluginId`. Safe for `EncryptedStore.writeEncrypted`, `rotateKey()`, and
 * `profileBackup.ts` without leaking plugin names or timestamps in filenames.
 */
export function wasmPluginKvFileName(pluginId: string): string {
  const canonical = canonicalizeWasmPluginId(pluginId);
  const digest = createHash("sha256")
    .update(`astra-wasm-kv:v1:${canonical}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `${WASM_PLUGIN_KV_FILE_PREFIX}${digest}.enc`;
}

/** True when `fileName` is a sealed WASM plugin KV file name (for `profileBackup.ts`). */
export function isWasmPluginKvFileName(fileName: string): boolean {
  return WASM_PLUGIN_KV_FILE_PATTERN.test(fileName);
}

/** Validates a KV key string against format, length, and traversal constraints. */
export function validateWasmKvKey(rawKey: unknown): { ok: true; key: string } | { ok: false; error: string } {
  if (typeof rawKey !== "string") {
    return { ok: false, error: "KV key must be a string." };
  }
  if (rawKey.length === 0 || rawKey.length > WASM_KV_MAX_KEY_LENGTH) {
    return {
      ok: false,
      error: `KV key length must be between 1 and ${WASM_KV_MAX_KEY_LENGTH} characters.`,
    };
  }
  if (
    rawKey.includes("..") ||
    rawKey.includes("\0") ||
    FORBIDDEN_KV_KEYS.has(rawKey) ||
    !VALID_KV_KEY_RE.test(rawKey)
  ) {
    return {
      ok: false,
      error:
        "KV key contains forbidden characters or reserved property names (allowed: A-Z, a-z, 0-9, '.', '_', ':', '/', '-'; no '..').",
    };
  }
  return { ok: true, key: rawKey };
}

interface PersistedWasmKvPayload {
  version: 1;
  pluginId: string;
  entries: Record<string, string>;
}

export interface HostKvGetFrameRequest {
  protocol?: string;
  kind: "host_kv_get";
  id: string;
  key: string;
}

export interface HostKvSetFrameRequest {
  protocol?: string;
  kind: "host_kv_set";
  id: string;
  key: string;
  value: string;
}

export interface HostKvDeleteFrameRequest {
  protocol?: string;
  kind: "host_kv_delete";
  id: string;
  key: string;
}

export interface HostKvListFrameRequest {
  protocol?: string;
  kind: "host_kv_list";
  id: string;
  prefix?: string;
  limit?: number;
}

export type HostKvFrameRequest =
  | HostKvGetFrameRequest
  | HostKvSetFrameRequest
  | HostKvDeleteFrameRequest
  | HostKvListFrameRequest;

export interface HostKvFrameResponse {
  protocol: typeof ASTRA_WASM_PROTOCOL_VERSION;
  kind: "host_kv_result";
  id: string;
  ok: boolean;
  blocked?: boolean;
  // get
  found?: boolean;
  value?: string | null;
  // set / delete
  key?: string;
  deleted?: boolean;
  bytesWritten?: number;
  // list / stats
  keys?: string[];
  keyCount?: number;
  totalKeys?: number;
  totalBytes?: number;
  truncated?: boolean;
  error?: string;
}

export interface WasmKvTelemetryEntry {
  pluginId?: string;
  keyCount?: number;
  totalBytes?: number;
  keys?: readonly string[];
  entries?: Record<string, unknown>;
}

export interface RedactedWasmKvTelemetry {
  pluginCount: number;
  totalKeys: number;
  totalBytes: number;
  quotaBytesPerPlugin: number;
  redacted: true;
}

/**
 * Strips all plugin KV keys, values, plugin identifiers, and secrets for safe inclusion in
 * support bundles or diagnostics (`supportBundle.ts`). Only non-secret aggregate counts remain.
 */
export function redactWasmKvTelemetry(
  input?:
    | WasmKvTelemetryEntry
    | readonly WasmKvTelemetryEntry[]
    | Readonly<Record<string, unknown>>
    | null,
): RedactedWasmKvTelemetry {
  const base: RedactedWasmKvTelemetry = {
    pluginCount: 0,
    totalKeys: 0,
    totalBytes: 0,
    quotaBytesPerPlugin: WASM_KV_MAX_TOTAL_BYTES,
    redacted: true,
  };
  if (!input || typeof input !== "object") return base;

  const list: readonly WasmKvTelemetryEntry[] = Array.isArray(input)
    ? (input as readonly WasmKvTelemetryEntry[])
    : [input as WasmKvTelemetryEntry];

  let pluginCount = 0;
  let totalKeys = 0;
  let totalBytes = 0;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    pluginCount += 1;
    const rawCount =
      typeof item.keyCount === "number" && Number.isFinite(item.keyCount) && item.keyCount >= 0
        ? Math.trunc(item.keyCount)
        : Array.isArray(item.keys)
          ? item.keys.length
          : item.entries && typeof item.entries === "object"
            ? Object.keys(item.entries).length
            : 0;
    const rawBytes =
      typeof item.totalBytes === "number" &&
      Number.isFinite(item.totalBytes) &&
      item.totalBytes >= 0
        ? Math.trunc(item.totalBytes)
        : 0;
    totalKeys += rawCount;
    totalBytes += rawBytes;
  }
  return {
    pluginCount,
    totalKeys,
    totalBytes,
    quotaBytesPerPlugin: WASM_KV_MAX_TOTAL_BYTES,
    redacted: true,
  };
}

/** Per-plugin serialization queues so rapid KV writes never race or lose updates. */
const writeQueues = new Map<string, Promise<unknown>>();

function serializePluginKvOp<T>(queueKey: string, work: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(work);
  writeQueues.set(queueKey, next);
  void next.finally(() => {
    if (writeQueues.get(queueKey) === next) {
      writeQueues.delete(queueKey);
    }
  });
  return next;
}

function measureEntriesBytes(entries: Readonly<Record<string, string>>): number {
  let total = 0;
  for (const [k, v] of Object.entries(entries)) {
    total += Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8");
  }
  return total;
}

export interface WasmPluginKvStoreOptions {
  pluginId: string;
  /** True only when manifest declares `"kv"` permission and host allows KV. */
  enabled: boolean;
  /** Required `EncryptedStore`; fails closed if null/undefined (zero plaintext on disk). */
  encryptedStore?: EncryptedStore | null;
  maxValueBytes?: number;
  maxKeys?: number;
  maxTotalBytes?: number;
  maxOpsPerRun?: number;
}

export class WasmPluginKvStore {
  readonly pluginId: string;
  readonly sealedFileName: string;
  private readonly enabled: boolean;
  private readonly encryptedStore: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly queueKey: string;
  private readonly maxValueBytes: number;
  private readonly maxKeys: number;
  private readonly maxTotalBytes: number;
  private readonly maxOpsPerRun: number;
  private opCount = 0;

  constructor(options: WasmPluginKvStoreOptions) {
    this.pluginId = canonicalizeWasmPluginId(options.pluginId);
    this.sealedFileName = wasmPluginKvFileName(this.pluginId);
    this.enabled = options.enabled;
    this.encryptedStore = options.encryptedStore ?? null;
    this.maxValueBytes = Math.max(
      64,
      Math.min(WASM_KV_MAX_VALUE_BYTES, Math.trunc(options.maxValueBytes ?? WASM_KV_MAX_VALUE_BYTES)),
    );
    this.maxKeys = Math.max(
      1,
      Math.min(WASM_KV_MAX_KEYS, Math.trunc(options.maxKeys ?? WASM_KV_MAX_KEYS)),
    );
    this.maxTotalBytes = Math.max(
      256,
      Math.min(WASM_KV_MAX_TOTAL_BYTES, Math.trunc(options.maxTotalBytes ?? WASM_KV_MAX_TOTAL_BYTES)),
    );
    this.maxOpsPerRun = Math.max(1, Math.trunc(options.maxOpsPerRun ?? WASM_KV_MAX_OPS_PER_RUN));

    if (this.encryptedStore) {
      // Plain path is purely a logical identity for SealedDocument; because `encryptedStore`
      // is strictly non-null, SealedDocument writes ONLY the AES-256-GCM sealed `.enc` file.
      const logicalPlain = join(
        this.encryptedStore.dataDir,
        WASM_PLUGIN_KV_DIR,
        `${this.sealedFileName.replace(/\.enc$/, ".json")}`,
      );
      this.doc = new SealedDocument(logicalPlain, this.encryptedStore, this.sealedFileName);
      this.queueKey = `${this.encryptedStore.dataDir}::${this.sealedFileName}`;
    } else {
      this.doc = null;
      this.queueKey = `unbacked::${this.sealedFileName}`;
    }
  }

  private consumeOpBudget(): string | null {
    if (this.opCount >= this.maxOpsPerRun) {
      return `Plugin KV operation limit reached (${this.maxOpsPerRun} operations per run).`;
    }
    this.opCount += 1;
    return null;
  }

  private async loadEntries(): Promise<Record<string, string>> {
    if (!this.doc) {
      throw new Error("Sealed plugin KV storage is unavailable (EncryptedStore not configured).");
    }
    const raw = await this.doc.read();
    if (raw === null) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Sealed plugin KV store payload is corrupted.");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as Record<string, unknown>)["version"] !== 1 ||
      (parsed as Record<string, unknown>)["pluginId"] !== this.pluginId
    ) {
      throw new Error("Sealed plugin KV store payload failed pluginId ownership check.");
    }
    const rawEntries = (parsed as Record<string, unknown>)["entries"];
    if (typeof rawEntries !== "object" || rawEntries === null || Array.isArray(rawEntries)) {
      return {};
    }
    const entries: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (typeof v === "string" && validateWasmKvKey(k).ok) {
        entries[k] = v;
      }
    }
    return entries;
  }

  private async saveEntries(entries: Readonly<Record<string, string>>): Promise<void> {
    if (!this.doc) {
      throw new Error("Sealed plugin KV storage is unavailable (EncryptedStore not configured).");
    }
    const sorted: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const key of Object.keys(entries).sort((a, b) => a.localeCompare(b))) {
      const value = entries[key];
      if (typeof value === "string") sorted[key] = value;
    }
    const payload: PersistedWasmKvPayload = {
      version: 1,
      pluginId: this.pluginId,
      entries: sorted,
    };
    await this.doc.write(JSON.stringify(payload));
  }

  private checkAccess(id: string): HostKvFrameResponse | null {
    if (!this.enabled) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: 'Plugin KV access denied: this plugin did not declare the "kv" permission.',
      };
    }
    if (!this.encryptedStore || !this.doc) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: "Plugin KV access unavailable: EncryptedStore is not configured on this host.",
      };
    }
    try {
      this.encryptedStore.verifyKeyAccess();
    } catch (err) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: withoutSecrets(
          err instanceof Error
            ? err.message
            : "Plugin KV access denied: EncryptedStore keyring is locked.",
        ),
      };
    }
    const budgetErr = this.consumeOpBudget();
    if (budgetErr) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: budgetErr,
      };
    }
    return null;
  }

  async get(req: HostKvGetFrameRequest): Promise<HostKvFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "kv";
    const denied = this.checkAccess(id);
    if (denied) return denied;

    const keyCheck = validateWasmKvKey(req.key);
    if (!keyCheck.ok) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: keyCheck.error,
      };
    }

    return serializePluginKvOp(this.queueKey, async () => {
      try {
        const entries = await this.loadEntries();
        const found = Object.prototype.hasOwnProperty.call(entries, keyCheck.key);
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: true,
          key: keyCheck.key,
          found,
          value: found ? (entries[keyCheck.key] ?? "") : null,
        };
      } catch (err) {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: false,
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    });
  }

  async set(req: HostKvSetFrameRequest): Promise<HostKvFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "kv";
    const denied = this.checkAccess(id);
    if (denied) return denied;

    const keyCheck = validateWasmKvKey(req.key);
    if (!keyCheck.ok) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: keyCheck.error,
      };
    }
    if (typeof req.value !== "string") {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: "KV value must be a UTF-8 string.",
      };
    }
    const valBytes = Buffer.byteLength(req.value, "utf8");
    if (valBytes > this.maxValueBytes) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: `KV value (${valBytes} bytes) exceeds maximum single-value limit (${this.maxValueBytes} bytes).`,
      };
    }

    return serializePluginKvOp(this.queueKey, async () => {
      try {
        const entries = await this.loadEntries();
        const existed = Object.prototype.hasOwnProperty.call(entries, keyCheck.key);
        const currentKeys = Object.keys(entries).length;
        if (!existed && currentKeys >= this.maxKeys) {
          return {
            protocol: ASTRA_WASM_PROTOCOL_VERSION,
            kind: "host_kv_result",
            id,
            ok: false,
            blocked: true,
            error: `Plugin KV key count quota exceeded (max ${this.maxKeys} keys).`,
          };
        }

        const nextEntries: Record<string, string> = Object.assign(
          Object.create(null) as Record<string, string>,
          entries,
          { [keyCheck.key]: req.value },
        );
        const nextTotalBytes = measureEntriesBytes(nextEntries);
        if (nextTotalBytes > this.maxTotalBytes) {
          return {
            protocol: ASTRA_WASM_PROTOCOL_VERSION,
            kind: "host_kv_result",
            id,
            ok: false,
            blocked: true,
            error: `Plugin KV storage quota exceeded (${nextTotalBytes} > ${this.maxTotalBytes} bytes).`,
          };
        }

        await this.saveEntries(nextEntries);
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: true,
          key: keyCheck.key,
          bytesWritten: valBytes,
          keyCount: Object.keys(nextEntries).length,
          totalBytes: nextTotalBytes,
        };
      } catch (err) {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: false,
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    });
  }

  async delete(req: HostKvDeleteFrameRequest): Promise<HostKvFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "kv";
    const denied = this.checkAccess(id);
    if (denied) return denied;

    const keyCheck = validateWasmKvKey(req.key);
    if (!keyCheck.ok) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: keyCheck.error,
      };
    }

    return serializePluginKvOp(this.queueKey, async () => {
      try {
        const entries = await this.loadEntries();
        const existed = Object.prototype.hasOwnProperty.call(entries, keyCheck.key);
        const remainingEntries: Record<string, string> = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries(entries)) {
          if (k !== keyCheck.key) remainingEntries[k] = v;
        }
        if (existed) {
          await this.saveEntries(remainingEntries);
        }
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: true,
          key: keyCheck.key,
          deleted: existed,
          keyCount: Object.keys(remainingEntries).length,
          totalBytes: measureEntriesBytes(remainingEntries),
        };
      } catch (err) {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: false,
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    });
  }

  async list(req: HostKvListFrameRequest): Promise<HostKvFrameResponse> {
    const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "kv";
    const denied = this.checkAccess(id);
    if (denied) return denied;

    const prefix = typeof req.prefix === "string" ? req.prefix : "";
    if (prefix.length > WASM_KV_MAX_KEY_LENGTH || prefix.includes("\0") || prefix.includes("..")) {
      return {
        protocol: ASTRA_WASM_PROTOCOL_VERSION,
        kind: "host_kv_result",
        id,
        ok: false,
        blocked: true,
        error: "Invalid KV list prefix.",
      };
    }
    const limit = Math.max(
      1,
      Math.min(
        this.maxKeys,
        Math.trunc(Number(req.limit ?? this.maxKeys)) || this.maxKeys,
      ),
    );

    return serializePluginKvOp(this.queueKey, async () => {
      try {
        const entries = await this.loadEntries();
        const allKeys = Object.keys(entries)
          .filter((k) => (prefix ? k.startsWith(prefix) : true))
          .sort((a, b) => a.localeCompare(b));
        const sliced = allKeys.slice(0, limit);
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: true,
          keys: sliced,
          totalKeys: allKeys.length,
          totalBytes: measureEntriesBytes(entries),
          truncated: allKeys.length > sliced.length,
        };
      } catch (err) {
        return {
          protocol: ASTRA_WASM_PROTOCOL_VERSION,
          kind: "host_kv_result",
          id,
          ok: false,
          error: withoutSecrets(err instanceof Error ? err.message : String(err)),
        };
      }
    });
  }

  async dispatch(req: HostKvFrameRequest): Promise<HostKvFrameResponse> {
    switch (req.kind) {
      case "host_kv_get":
        return this.get(req);
      case "host_kv_set":
        return this.set(req);
      case "host_kv_delete":
        return this.delete(req);
      case "host_kv_list":
        return this.list(req);
    }
  }
}
