import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  scryptSync,
} from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import {
  chmod,
  constants as fsConstants,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { searchableText, tokenize, type Memory } from "./memory.ts";
import { isInside } from "./riskRules.ts";
import {
  resolveLocalSecretBackend,
  type LocalSecretBackendProbe,
  type LocalSecretBackendResolution,
} from "./secrets.ts";
import { HerStore } from "./store.ts";

const MAGIC_AAD_PREFIX = "astranavi-enc:v1:";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SALT_LENGTH = 32;
const KEY_LENGTH = 32;
const SCRYPT_PARAMS = { N: 2 ** 16, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;
const SEALED_FIELD_PREFIX = "enc:v1:";
const DEFAULT_KEY_SLOT = "master-key";

export type KeyUnavailableReason =
  | "keyring_unavailable"
  | "keyring_locked"
  | "key_missing_for_existing_ciphertext"
  | "passphrase_required";

export interface KeyUnavailableErrorOptions {
  reason: KeyUnavailableReason;
  dataDir: string;
  existingCiphertextFiles: readonly string[];
  recoverySupported?: boolean;
  message?: string;
  cause?: unknown;
}

function buildKeyUnavailableMessage(
  reason: KeyUnavailableReason,
  dataDir: string,
  existingCiphertextFiles: readonly string[],
): string {
  const existing =
    existingCiphertextFiles.length > 0
      ? ` Existing encrypted data (${existingCiphertextFiles.join(", ")}) in "${dataDir}" was left untouched.`
      : "";
  switch (reason) {
    case "key_missing_for_existing_ciphertext":
      return `Encryption key is missing from the OS keyring for existing encrypted data in "${dataDir}". Refusing to generate a new key.${existing}`;
    case "keyring_locked":
      return `OS keyring is locked or failed to decrypt the master key for "${dataDir}".${existing}`;
    case "keyring_unavailable":
      return `No OS keyring or Electron safeStorage backend is available for "${dataDir}".${existing}`;
    case "passphrase_required":
      return `An explicit passphrase, key, or OS keyring is required to access encrypted storage in "${dataDir}".${existing}`;
  }
}

export class KeyUnavailableError extends Error {
  readonly code = "KEY_UNAVAILABLE" as const;
  readonly reason: KeyUnavailableReason;
  readonly dataDir: string;
  readonly existingCiphertextFiles: string[];
  readonly ciphertextDetected: boolean;
  readonly recoverySupported: boolean;

  constructor(options: KeyUnavailableErrorOptions) {
    const existing = [...options.existingCiphertextFiles];
    super(
      options.message ?? buildKeyUnavailableMessage(options.reason, options.dataDir, existing),
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "KeyUnavailableError";
    this.reason = options.reason;
    this.dataDir = options.dataDir;
    this.existingCiphertextFiles = existing;
    this.ciphertextDetected = existing.length > 0;
    this.recoverySupported = options.recoverySupported ?? true;
  }
}

export interface KeyAvailabilityStatus {
  available: boolean;
  reason: KeyUnavailableReason | null;
  mode: "passphrase" | "raw-key" | "os-keyring" | "unavailable";
  dataDir: string;
  existingCiphertextFiles: string[];
  ciphertextDetected: boolean;
  recoverySupported: boolean;
  message: string | null;
}

const SEALED_SQLITE_CHECKS: readonly { table: string; sql: string }[] = [
  {
    table: "turns",
    sql: "SELECT 1 AS hit FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "memory_facts",
    sql: "SELECT 1 AS hit FROM memory_facts WHERE text LIKE 'enc:v1:%' OR subject LIKE 'enc:v1:%' OR field LIKE 'enc:v1:%' OR value LIKE 'enc:v1:%' OR quarantine_reason LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "memory_edges",
    sql: "SELECT 1 AS hit FROM memory_edges WHERE source_entity LIKE 'enc:v1:%' OR relation LIKE 'enc:v1:%' OR target_entity LIKE 'enc:v1:%' OR namespace LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "owner_rules",
    sql: "SELECT 1 AS hit FROM owner_rules WHERE text LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "episodes",
    sql: "SELECT 1 AS hit FROM episodes WHERE summary LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "episode_contexts",
    sql: "SELECT 1 AS hit FROM episode_contexts WHERE window_title LIKE 'enc:v1:%' OR file_uri LIKE 'enc:v1:%' OR calendar_event LIKE 'enc:v1:%' OR participants_json LIKE 'enc:v1:%' OR transcript_excerpt LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "connector_items",
    sql: "SELECT 1 AS hit FROM connector_items WHERE source_uri LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR text LIKE 'enc:v1:%' OR tags_json LIKE 'enc:v1:%' OR metadata_json LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "screen_timeline",
    sql: "SELECT 1 AS hit FROM screen_timeline WHERE app LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' OR path LIKE 'enc:v1:%' LIMIT 1",
  },
  {
    table: "actions",
    sql: "SELECT 1 AS hit FROM actions WHERE detail LIKE 'enc:v1:%' LIMIT 1",
  },
];

function isBase64Byte(b: number): boolean {
  return (
    (b >= 0x41 && b <= 0x5a) || // A-Z
    (b >= 0x61 && b <= 0x7a) || // a-z
    (b >= 0x30 && b <= 0x39) || // 0-9
    b === 0x2b || // +
    b === 0x2f || // /
    b === 0x3d // =
  );
}

function checkSqliteSymlinkError(dbPath: string): Error | null {
  const targets: readonly [string, string][] = [
    [dbPath, "SQLite database"],
    [`${dbPath}-wal`, "WAL file"],
    [`${dbPath}-shm`, "SHM file"],
  ];
  for (const [candidate, label] of targets) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        return new Error(`Refused symlink ${label} "${basename(candidate)}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return error instanceof Error ? error : new Error(String(error));
      }
    }
  }
  return null;
}

function assertNoSymlinkFilesInDataDir(dataDir: string): void {
  if (!existsSync(dataDir)) return;
  try {
    const entries = readdirSync(dataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.endsWith(".tmp") || !entry.name.endsWith(".enc")) continue;
      const targetPath = join(dataDir, entry.name);
      if (lstatSync(targetPath).isSymbolicLink()) {
        throw new Error(`Refused symlink target "${entry.name}".`);
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Refused symlink ")) {
      throw error;
    }
    // Non-directory or unreadable; let normal callers handle.
  }
  const sqliteSymErr = checkSqliteSymlinkError(join(dataDir, "her.db"));
  if (sqliteSymErr) {
    throw sqliteSymErr;
  }
}

function extractSealedEnvelopesFromWal(
  walPath: string,
): { rawJson: string; context?: string }[] {
  let buf: Buffer;
  try {
    const st = lstatSync(walPath);
    if (st.isSymbolicLink() || st.size === 0) return [];
    buf = readFileSync(walPath);
  } catch {
    return [];
  }

  const prefix = Buffer.from(SEALED_FIELD_PREFIX, "utf8");
  const found: { rawJson: string; context?: string }[] = [];
  let searchFrom = 0;

  while (searchFrom < buf.length) {
    const idx = buf.indexOf(prefix, searchFrom);
    if (idx === -1) break;
    const start = idx + prefix.length;
    searchFrom = start;

    let pos = start;
    const decodedChunks: Buffer[] = [];
    let totalDecodedBytes = 0;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    let invalid = false;
    const maxEnd = Math.min(buf.length, start + 1024 * 1024);

    while (pos + 4 <= maxEnd) {
      const b0 = buf[pos] ?? -1;
      const b1 = buf[pos + 1] ?? -1;
      const b2 = buf[pos + 2] ?? -1;
      const b3 = buf[pos + 3] ?? -1;
      if (!isBase64Byte(b0) || !isBase64Byte(b1) || !isBase64Byte(b2) || !isBase64Byte(b3)) {
        break;
      }
      const chunkStr = buf.subarray(pos, pos + 4).toString("ascii");
      const chunkBytes = Buffer.from(chunkStr, "base64");
      if (pos === start && chunkBytes[0] !== 0x7b) {
        invalid = true;
        break;
      }
      const baseByteLen = totalDecodedBytes;
      decodedChunks.push(chunkBytes);
      totalDecodedBytes += chunkBytes.length;

      for (let i = 0; i < chunkBytes.length; i += 1) {
        const b = chunkBytes[i] ?? -1;
        if (escaped) {
          escaped = false;
          continue;
        }
        if (inString) {
          if (b === 0x5c) {
            escaped = true;
          } else if (b === 0x22) {
            inString = false;
          }
          continue;
        }
        if (b === 0x22) {
          inString = true;
        } else if (b === 0x7b) {
          depth += 1;
        } else if (b === 0x7d) {
          depth -= 1;
          if (depth === 0) {
            closedAt = baseByteLen + i + 1;
            break;
          }
          if (depth < 0) {
            invalid = true;
            break;
          }
        }
      }

      pos += 4;
      if (invalid || closedAt !== -1 || chunkStr.includes("=")) {
        break;
      }
    }

    if (!invalid && closedAt !== -1) {
      const rawJson = Buffer.concat(decodedChunks).subarray(0, closedAt).toString("utf8");
      try {
        const env = parseEnvelope(rawJson);
        found.push({ rawJson, ...(env.context ? { context: env.context } : {}) });
        searchFrom = pos;
      } catch {
        // Not a valid sealed envelope; keep scanning.
      }
    }
  }

  return found;
}

function walContainsSealedMarker(walPath: string): boolean {
  try {
    const st = lstatSync(walPath);
    if (st.isSymbolicLink() || st.size === 0) return false;
    const buf = readFileSync(walPath);
    return buf.includes(Buffer.from(SEALED_FIELD_PREFIX, "utf8"));
  } catch {
    return false;
  }
}

function hasSqliteWalHeader(walPath: string): boolean {
  try {
    if (lstatSync(walPath).isSymbolicLink()) return false;
    const buf = readFileSync(walPath);
    if (buf.length < 4) return false;
    const magic = buf.readUInt32BE(0);
    return magic === 0x377f0682 || magic === 0x377f0683;
  } catch {
    return false;
  }
}

function withSqliteProbeHandle<T>(
  dbPath: string,
  fn: (db: DatabaseSync) => T,
):
  | { ok: true; value: T; hadWal: boolean; empty: boolean }
  | { ok: false; error: unknown; hadWal: boolean; empty: boolean; symlinkRefused?: boolean } {
  let stSize: number;
  try {
    const st = lstatSync(dbPath);
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        error: new Error(`Refused symlink SQLite database "${basename(dbPath)}".`),
        hadWal: false,
        empty: false,
        symlinkRefused: true,
      };
    }
    stSize = st.size;
  } catch (error) {
    const sidecarSymErr = checkSqliteSymlinkError(dbPath);
    if (sidecarSymErr) {
      let walPresent: boolean;
      try {
        walPresent = lstatSync(`${dbPath}-wal`).isSymbolicLink();
      } catch {
        walPresent = false;
      }
      return {
        ok: false,
        error: sidecarSymErr,
        hadWal: walPresent,
        empty: false,
        symlinkRefused: true,
      };
    }
    return { ok: false, error, hadWal: false, empty: true };
  }

  const walPath = `${dbPath}-wal`;
  let walSize: number;
  try {
    const walSt = lstatSync(walPath);
    if (walSt.isSymbolicLink()) {
      return {
        ok: false,
        error: new Error(`Refused symlink WAL file "${basename(walPath)}".`),
        hadWal: true,
        empty: false,
        symlinkRefused: true,
      };
    }
    walSize = walSt.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, error, hadWal: true, empty: false };
    }
    walSize = 0;
  }

  const shmPath = `${dbPath}-shm`;
  try {
    const shmSt = lstatSync(shmPath);
    if (shmSt.isSymbolicLink()) {
      return {
        ok: false,
        error: new Error(`Refused symlink SHM file "${basename(shmPath)}".`),
        hadWal: walSize > 0,
        empty: false,
        symlinkRefused: true,
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, error, hadWal: walSize > 0, empty: false };
    }
  }

  if (stSize === 0 && walSize === 0) {
    return {
      ok: false,
      error: new Error("SQLite database is empty."),
      hadWal: false,
      empty: true,
    };
  }

  if (walSize === 0) {
    // No WAL to replay: always use ?immutable=1 so read-only probing never creates -wal/-shm.
    const target = `${pathToFileURL(dbPath).href}?immutable=1`;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(target, { readOnly: true });
      return { ok: true, value: fn(db), hadWal: false, empty: false };
    } catch (error) {
      return { ok: false, error, hadWal: false, empty: false };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors during read-only probe
      }
    }
  }

  // Non-empty her.db-wal: copy her.db + her.db-wal into an ephemeral 0o700 temp directory
  // so SQLite replays overflow pages & UTF-8 rows natively without creating her.db-shm in dataDir.
  let probeDir: string | null = null;
  let db: DatabaseSync | null = null;
  try {
    probeDir = mkdtempSync(join(tmpdir(), "astra-wal-probe-"));
    chmodSync(probeDir, 0o700);
    const tmpDbPath = join(probeDir, "her.db");
    const tmpWalPath = `${tmpDbPath}-wal`;
    copyFileSync(dbPath, tmpDbPath);
    copyFileSync(walPath, tmpWalPath);
    db = new DatabaseSync(tmpDbPath);
    return { ok: true, value: fn(db), hadWal: true, empty: false };
  } catch (error) {
    return { ok: false, error, hadWal: true, empty: false };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors during temp WAL probe
    }
    if (probeDir) {
      try {
        rmSync(probeDir, { recursive: true, force: true });
      } catch {
        // ignore temp dir cleanup errors
      }
    }
  }
}

function hasSealedRowsInSqlite(dbPath: string): boolean {
  if (checkSqliteSymlinkError(dbPath)) return false;
  if (!existsSync(dbPath)) return false;
  const walPath = `${dbPath}-wal`;
  const probe = withSqliteProbeHandle(dbPath, (db) => {
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as { name?: unknown }[]
      )
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter(Boolean),
    );
    for (const check of SEALED_SQLITE_CHECKS) {
      if (!tables.has(check.table)) continue;
      if (db.prepare(check.sql).get() !== undefined) {
        return true;
      }
    }
    return false;
  });

  if (probe.empty || (!probe.ok && probe.symlinkRefused)) return false;
  if (probe.ok && probe.value) return true;
  if (probe.hadWal) {
    if (!probe.ok) {
      return extractSealedEnvelopesFromWal(walPath).length > 0 || walContainsSealedMarker(walPath);
    }
    if (!hasSqliteWalHeader(walPath)) {
      return extractSealedEnvelopesFromWal(walPath).length > 0 || walContainsSealedMarker(walPath);
    }
  }
  return false;
}

/**
 * Scans `dataDir` read-only for existing encrypted artifacts (`memory.enc`, `conversations.enc`,
 * any `*.enc` envelope files, and `enc:v1:` sealed rows in `her.db`) without mutating files
 * or creating WAL/SHM sidecars.
 */
export function detectExistingCiphertextSync(dataDir: string): string[] {
  if (!dataDir || typeof dataDir !== "string" || dataDir.trim() === "") return [];
  const resolvedDir = resolve(dataDir);
  if (!existsSync(resolvedDir)) return [];

  const found: string[] = [];
  try {
    const entries = readdirSync(resolvedDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".tmp")) continue;
      if (entry.name.endsWith(".enc")) {
        found.push(entry.name);
      }
    }
  } catch {
    // Non-directory or unreadable; fall through cleanly.
  }

  const dbPath = join(resolvedDir, "her.db");
  if (existsSync(dbPath) && hasSealedRowsInSqlite(dbPath)) {
    found.push("her.db");
  }

  return found.sort();
}

export interface EncryptedEnvelope {
  version: 1;
  alg: "aes-256-gcm";
  kdf: "scrypt" | "hkdf";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  context?: string;
}

export interface KeyringSecretBackend {
  getSecret(keyId: string): Buffer | null;
  setSecret(keyId: string, secret: Buffer): void;
}

export interface EncryptedStoreOptions {
  dataDir: string;
  passphrase?: string;
  key?: Uint8Array;
  keyFileName?: string;
  secretBackend?: LocalSecretBackendProbe;
  keyring?: KeyringSecretBackend;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

function weekdayToken(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return WEEKDAYS[new Date(ms).getUTCDay()] ?? "";
}

function parseStringArrayJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(raw: EncryptedEnvelope | string): EncryptedEnvelope {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error("Invalid encrypted envelope: malformed JSON.");
    }
  }
  if (!isRecord(obj)) {
    throw new Error("Invalid encrypted envelope: expected object.");
  }
  if (obj["version"] !== 1 || obj["alg"] !== "aes-256-gcm") {
    throw new Error("Unsupported encrypted envelope version or algorithm.");
  }
  const kdf = obj["kdf"];
  if (kdf !== "scrypt" && kdf !== "hkdf") {
    throw new Error("Unsupported encrypted envelope KDF.");
  }
  for (const field of ["salt", "iv", "tag", "ciphertext"] as const) {
    if (typeof obj[field] !== "string" || obj[field].length === 0) {
      throw new Error(`Invalid encrypted envelope: missing "${field}".`);
    }
  }
  return {
    version: 1,
    alg: "aes-256-gcm",
    kdf,
    salt: obj["salt"] as string,
    iv: obj["iv"] as string,
    tag: obj["tag"] as string,
    ciphertext: obj["ciphertext"] as string,
    ...(typeof obj["context"] === "string" ? { context: obj["context"] } : {}),
  };
}

function validateRelativeName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    trimmed.includes("..") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    basename(trimmed) !== trimmed
  ) {
    throw new Error(`Unsafe encrypted store entry name "${name}".`);
  }
  return trimmed;
}

/**
 * Authenticated AES-256-GCM at-rest store for Astra Navi memory, conversations,
 * and backups. Requires explicit passphrases (`scryptSync`), raw keys, or an active
 * OS keyring (`hkdfSync`) and fails closed without creating sibling plaintext key files.
 */
export class EncryptedStore {
  readonly dataDir: string;
  readonly secretBackendResolution: LocalSecretBackendResolution;

  private passphrase: string | null = null;
  private rawMasterKey: Buffer | null = null;
  private readonly keyFileName: string;
  private readonly keyring?: KeyringSecretBackend;
  private readonly hasExplicitSecretBackendProbe: boolean;
  private readonly scryptCache = new Map<string, Buffer>();
  private readonly attachedStores = new Set<HerStore>();
  private blindKeyCache: Buffer | null = null;
  private fieldSalt: Buffer | null = null;

  constructor(options: EncryptedStoreOptions) {
    if (!options.dataDir || typeof options.dataDir !== "string" || options.dataDir.trim() === "") {
      throw new Error("EncryptedStore requires a non-empty dataDir.");
    }
    this.dataDir = resolve(options.dataDir);

    if (options.passphrase !== undefined) {
      if (typeof options.passphrase !== "string" || options.passphrase.trim().length === 0) {
        throw new KeyUnavailableError({
          reason: "passphrase_required",
          dataDir: this.dataDir,
          existingCiphertextFiles: detectExistingCiphertextSync(this.dataDir),
          message: "EncryptedStore passphrase cannot be empty or whitespace-only.",
        });
      }
      this.passphrase = options.passphrase;
    }

    if (options.key !== undefined) {
      if (options.key.length !== KEY_LENGTH) {
        throw new Error(`EncryptedStore key must be exactly ${KEY_LENGTH} bytes.`);
      }
      this.rawMasterKey = Buffer.from(options.key);
    }

    this.keyFileName = validateRelativeName(options.keyFileName ?? DEFAULT_KEY_SLOT);
    this.keyring = options.keyring;
    this.hasExplicitSecretBackendProbe = options.secretBackend !== undefined;
    this.secretBackendResolution = resolveLocalSecretBackend(
      options.secretBackend ?? {
        platform: process.platform,
        safeStorageAvailable: Boolean(options.keyring),
        hasSecretService: Boolean(options.keyring),
      },
    );
  }

  private keyringId(): string {
    return `astranavi:${this.dataDir}:${this.keyFileName}`;
  }

  private wrapKeyringError(error: unknown, existingCiphertextFiles: readonly string[]): KeyUnavailableError {
    if (error instanceof KeyUnavailableError) {
      return new KeyUnavailableError({
        reason: error.reason,
        dataDir: this.dataDir,
        existingCiphertextFiles,
        recoverySupported: error.recoverySupported,
        message: error.message,
        cause: error,
      });
    }
    return new KeyUnavailableError({
      reason: "keyring_locked",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      cause: error,
    });
  }

  private ensureKeyMaterial(): { mode: "scrypt" | "hkdf"; secret: string | Buffer } {
    if (this.passphrase !== null) {
      return { mode: "scrypt", secret: this.passphrase };
    }
    if (this.rawMasterKey !== null) {
      return { mode: "hkdf", secret: this.rawMasterKey };
    }

    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    if (this.secretBackendResolution.backend === "os-keyring" && this.keyring) {
      const id = this.keyringId();
      let existing: Buffer | null;
      try {
        existing = this.keyring.getSecret(id);
      } catch (error) {
        throw this.wrapKeyringError(error, existingCiphertextFiles);
      }

      if (existing && existing.length === KEY_LENGTH) {
        this.rawMasterKey = Buffer.from(existing);
        return { mode: "hkdf", secret: this.rawMasterKey };
      }

      if (existingCiphertextFiles.length > 0) {
        throw new KeyUnavailableError({
          reason: "key_missing_for_existing_ciphertext",
          dataDir: this.dataDir,
          existingCiphertextFiles,
        });
      }

      assertNoSymlinkFilesInDataDir(this.dataDir);
      const generated = randomBytes(KEY_LENGTH);
      try {
        this.keyring.setSecret(id, generated);
      } catch (error) {
        throw this.wrapKeyringError(error, existingCiphertextFiles);
      }
      this.rawMasterKey = generated;
      return { mode: "hkdf", secret: this.rawMasterKey };
    }

    const reason: KeyUnavailableReason =
      this.hasExplicitSecretBackendProbe || this.keyring !== undefined
        ? "keyring_unavailable"
        : existingCiphertextFiles.length > 0
          ? "key_missing_for_existing_ciphertext"
          : "passphrase_required";
    throw new KeyUnavailableError({
      reason,
      dataDir: this.dataDir,
      existingCiphertextFiles,
    });
  }

  private verifyExistingCiphertextAccess(): void {
    if (!existsSync(this.dataDir)) return;
    assertNoSymlinkFilesInDataDir(this.dataDir);

    const entries = readdirSync(this.dataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.endsWith(".tmp") || !entry.name.endsWith(".enc")) continue;
      const targetPath = join(this.dataDir, entry.name);
      const st = lstatSync(targetPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink target "${entry.name}".`);
      }
      if (!st.isFile()) continue;
      const raw = readFileSync(targetPath, "utf8");
      this.unseal(raw, entry.name);
    }

    const dbPath = join(this.dataDir, "her.db");
    if (!existsSync(dbPath)) return;

    const verifiedPrefixes = new Set<string>();
    const walPath = `${dbPath}-wal`;
    let decrypting = false;
    const probe = withSqliteProbeHandle(dbPath, (db) => {
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as { name?: unknown }[]
        )
          .map((row) => (typeof row.name === "string" ? row.name : ""))
          .filter(Boolean),
      );

      if (tables.has("turns")) {
        const row = db
          .prepare(
            "SELECT id, said, reply FROM turns WHERE said LIKE 'enc:v1:%' OR reply LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as { id: number; said: string; reply: string } | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.said === "string" && this.isSealedField(row.said)) {
            this.unsealField(row.said, "turn:said");
          }
          if (typeof row.reply === "string" && this.isSealedField(row.reply)) {
            this.unsealField(row.reply, "turn:reply");
          }
          decrypting = false;
          verifiedPrefixes.add("turn");
        }
      }

      if (tables.has("memory_facts")) {
        const row = db
          .prepare(
            "SELECT id, subject, field, value, text, quarantine_reason FROM memory_facts WHERE text LIKE 'enc:v1:%' OR subject LIKE 'enc:v1:%' OR field LIKE 'enc:v1:%' OR value LIKE 'enc:v1:%' OR quarantine_reason LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              subject: string;
              field: string;
              value: string;
              text: string;
              quarantine_reason: string | null;
            }
          | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.text === "string" && this.isSealedField(row.text)) {
            this.unsealField(row.text, `fact:${row.id}:text`);
          }
          if (typeof row.subject === "string" && this.isSealedField(row.subject)) {
            this.unsealField(row.subject, `fact:${row.id}:subject`);
          }
          if (typeof row.field === "string" && this.isSealedField(row.field)) {
            this.unsealField(row.field, `fact:${row.id}:field`);
          }
          if (typeof row.value === "string" && this.isSealedField(row.value)) {
            this.unsealField(row.value, `fact:${row.id}:value`);
          }
          if (typeof row.quarantine_reason === "string" && this.isSealedField(row.quarantine_reason)) {
            this.unsealField(row.quarantine_reason, `fact:${row.id}:quarantine_reason`);
          }
          decrypting = false;
          verifiedPrefixes.add("fact");
        }
      }

      if (tables.has("memory_edges")) {
        const row = db
          .prepare(
            "SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges WHERE source_entity LIKE 'enc:v1:%' OR relation LIKE 'enc:v1:%' OR target_entity LIKE 'enc:v1:%' OR namespace LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              source_entity: string;
              relation: string;
              target_entity: string;
              namespace: string;
            }
          | undefined;
        if (row) {
          decrypting = true;
          if (typeof row.source_entity === "string" && this.isSealedField(row.source_entity)) {
            this.unsealField(row.source_entity, `edge:${row.id}:source`);
          }
          if (typeof row.relation === "string" && this.isSealedField(row.relation)) {
            this.unsealField(row.relation, `edge:${row.id}:relation`);
          }
          if (typeof row.target_entity === "string" && this.isSealedField(row.target_entity)) {
            this.unsealField(row.target_entity, `edge:${row.id}:target`);
          }
          if (typeof row.namespace === "string" && this.isSealedField(row.namespace)) {
            this.unsealField(row.namespace, `edge:${row.id}:namespace`);
          }
          decrypting = false;
          verifiedPrefixes.add("edge");
        }
      }

      if (tables.has("owner_rules")) {
        const row = db
          .prepare("SELECT id, text FROM owner_rules WHERE text LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: string; text: string } | undefined;
        if (row && typeof row.text === "string" && this.isSealedField(row.text)) {
          decrypting = true;
          this.unsealField(row.text, `owner_rule:${row.id}:text`);
          decrypting = false;
          verifiedPrefixes.add("owner_rule");
        }
      }

      if (tables.has("episodes")) {
        const row = db
          .prepare("SELECT id, summary FROM episodes WHERE summary LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: number; summary: string } | undefined;
        if (row && typeof row.summary === "string" && this.isSealedField(row.summary)) {
          decrypting = true;
          this.unsealField(row.summary, `ep:${row.id}:summary`);
          decrypting = false;
          verifiedPrefixes.add("ep_summary");
        }
      }

      if (tables.has("episode_contexts")) {
        const row = db
          .prepare(
            "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts WHERE window_title LIKE 'enc:v1:%' OR file_uri LIKE 'enc:v1:%' OR calendar_event LIKE 'enc:v1:%' OR participants_json LIKE 'enc:v1:%' OR transcript_excerpt LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              episode_id: number;
              window_title: string;
              file_uri: string;
              calendar_event: string;
              participants_json: string;
              transcript_excerpt: string;
              url: string;
            }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.window_title, `ep:${row.episode_id}:window_title`],
            [row.file_uri, `ep:${row.episode_id}:file_uri`],
            [row.calendar_event, `ep:${row.episode_id}:calendar_event`],
            [row.participants_json, `ep:${row.episode_id}:participants`],
            [row.transcript_excerpt, `ep:${row.episode_id}:transcript`],
            [row.url, `ep:${row.episode_id}:url`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("ep_ctx");
        }
      }

      if (tables.has("connector_items")) {
        const row = db
          .prepare(
            "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items WHERE source_uri LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR text LIKE 'enc:v1:%' OR tags_json LIKE 'enc:v1:%' OR metadata_json LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | {
              id: string;
              source_uri: string;
              title: string;
              text: string;
              tags_json: string;
              metadata_json: string;
            }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.source_uri, `conn:${row.id}:source_uri`],
            [row.title, `conn:${row.id}:title`],
            [row.text, `conn:${row.id}:text`],
            [row.tags_json, `conn:${row.id}:tags`],
            [row.metadata_json, `conn:${row.id}:metadata`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("conn");
        }
      }

      if (tables.has("screen_timeline")) {
        const row = db
          .prepare(
            "SELECT id, app, title, url, path FROM screen_timeline WHERE app LIKE 'enc:v1:%' OR title LIKE 'enc:v1:%' OR url LIKE 'enc:v1:%' OR path LIKE 'enc:v1:%' LIMIT 1",
          )
          .get() as
          | { id: number; app: string; title: string; url: string; path: string }
          | undefined;
        if (row) {
          const fields: readonly [string, string][] = [
            [row.app, `st:${row.id}:app`],
            [row.title, `st:${row.id}:title`],
            [row.url, `st:${row.id}:url`],
            [row.path, `st:${row.id}:path`],
          ];
          decrypting = true;
          for (const [val, ctx] of fields) {
            if (typeof val === "string" && this.isSealedField(val)) {
              this.unsealField(val, ctx);
            }
          }
          decrypting = false;
          verifiedPrefixes.add("st");
        }
      }

      if (tables.has("actions")) {
        const row = db
          .prepare("SELECT id, detail FROM actions WHERE detail LIKE 'enc:v1:%' LIMIT 1")
          .get() as { id: number; detail: string } | undefined;
        if (row && typeof row.detail === "string" && this.isSealedField(row.detail)) {
          decrypting = true;
          this.unsealField(row.detail, `action:${row.id}:detail`);
          decrypting = false;
          verifiedPrefixes.add("action");
        }
      }
    });

    if (!probe.ok && probe.symlinkRefused) {
      throw probe.error;
    }
    if (probe.empty) return;
    if (!probe.ok) {
      if (decrypting || !probe.hadWal) {
        throw probe.error;
      }
    }

    if (probe.hadWal && (!probe.ok || !hasSqliteWalHeader(walPath))) {
      const walEnvelopes = extractSealedEnvelopesFromWal(walPath);
      const latestByPrefix = new Map<string, { rawJson: string; context?: string }>();
      for (const env of walEnvelopes) {
        const prefix = env.context?.split(":")[0] ?? "field";
        latestByPrefix.set(prefix, env);
      }
      let unsealedFromWal = 0;
      for (const [prefix, env] of latestByPrefix.entries()) {
        if (
          (prefix === "turn" && verifiedPrefixes.has("turn")) ||
          (prefix === "fact" && verifiedPrefixes.has("fact")) ||
          (prefix === "edge" && verifiedPrefixes.has("edge")) ||
          (prefix === "owner_rule" && verifiedPrefixes.has("owner_rule")) ||
          (prefix === "action" && verifiedPrefixes.has("action")) ||
          (prefix === "conn" && verifiedPrefixes.has("conn")) ||
          (prefix === "st" && verifiedPrefixes.has("st")) ||
          (prefix === "ep" && verifiedPrefixes.has("ep_summary") && verifiedPrefixes.has("ep_ctx"))
        ) {
          continue;
        }
        this.unseal(env.rawJson, env.context);
        unsealedFromWal += 1;
      }
      if (unsealedFromWal === 0 && walContainsSealedMarker(walPath)) {
        throw new Error(
          `Encrypted WAL data in "${basename(walPath)}" could not be replayed or verified.`,
        );
      }
      if (!probe.ok && walEnvelopes.length === 0) {
        throw probe.error;
      }
    }
  }

  /**
   * Probes key availability and authenticates existing ciphertext (`.enc` envelopes and
   * sealed `her.db` rows) without creating sibling key files or WAL/SHM sidecars.
   */
  verifyKeyAccess(): KeyAvailabilityStatus {
    assertNoSymlinkFilesInDataDir(this.dataDir);
    const material = this.ensureKeyMaterial();
    if (material.mode === "scrypt") {
      this.fieldSalt ??= randomBytes(SALT_LENGTH);
      this.deriveEnvelopeKey("scrypt", this.fieldSalt, "field");
      this.getBlindKey();
    }
    this.verifyExistingCiphertextAccess();
    return this.getKeyStatus();
  }

  /** Non-throwing inspection of key material availability and existing ciphertext. */
  getKeyStatus(): KeyAvailabilityStatus {
    const existingCiphertextFiles = detectExistingCiphertextSync(this.dataDir);
    const ciphertextDetected = existingCiphertextFiles.length > 0;

    if (this.passphrase !== null) {
      return {
        available: true,
        reason: null,
        mode: "passphrase",
        dataDir: this.dataDir,
        existingCiphertextFiles,
        ciphertextDetected,
        recoverySupported: true,
        message: null,
      };
    }

    if (this.rawMasterKey !== null) {
      return {
        available: true,
        reason: null,
        mode:
          this.keyring && this.secretBackendResolution.backend === "os-keyring"
            ? "os-keyring"
            : "raw-key",
        dataDir: this.dataDir,
        existingCiphertextFiles,
        ciphertextDetected,
        recoverySupported: true,
        message: null,
      };
    }

    if (this.secretBackendResolution.backend === "os-keyring" && this.keyring) {
      try {
        const existing = this.keyring.getSecret(this.keyringId());
        if (existing && existing.length === KEY_LENGTH) {
          return {
            available: true,
            reason: null,
            mode: "os-keyring",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            ciphertextDetected,
            recoverySupported: true,
            message: null,
          };
        }
        if (ciphertextDetected) {
          const reason: KeyUnavailableReason = "key_missing_for_existing_ciphertext";
          return {
            available: false,
            reason,
            mode: "unavailable",
            dataDir: this.dataDir,
            existingCiphertextFiles,
            ciphertextDetected,
            recoverySupported: true,
            message: buildKeyUnavailableMessage(reason, this.dataDir, existingCiphertextFiles),
          };
        }
        return {
          available: true,
          reason: null,
          mode: "os-keyring",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          ciphertextDetected: false,
          recoverySupported: true,
          message: null,
        };
      } catch (error) {
        const wrapped = this.wrapKeyringError(error, existingCiphertextFiles);
        return {
          available: false,
          reason: wrapped.reason,
          mode: "unavailable",
          dataDir: this.dataDir,
          existingCiphertextFiles,
          ciphertextDetected,
          recoverySupported: wrapped.recoverySupported,
          message: wrapped.message,
        };
      }
    }

    const reason: KeyUnavailableReason =
      this.hasExplicitSecretBackendProbe || this.keyring !== undefined
        ? "keyring_unavailable"
        : ciphertextDetected
          ? "key_missing_for_existing_ciphertext"
          : "passphrase_required";
    return {
      available: false,
      reason,
      mode: "unavailable",
      dataDir: this.dataDir,
      existingCiphertextFiles,
      ciphertextDetected,
      recoverySupported: true,
      message: buildKeyUnavailableMessage(reason, this.dataDir, existingCiphertextFiles),
    };
  }

  private deriveEnvelopeKey(
    kdf: "scrypt" | "hkdf",
    salt: Buffer,
    context: string,
  ): Buffer {
    const material = this.ensureKeyMaterial();
    if (kdf === "scrypt") {
      if (material.mode !== "scrypt" || typeof material.secret !== "string") {
        throw new Error(
          "Encrypted payload requires a passphrase, but store is using keyring/raw-key mode.",
        );
      }
      const cacheKey = `${salt.toString("hex")}:${material.secret}`;
      let master = this.scryptCache.get(cacheKey);
      if (!master) {
        master = scryptSync(material.secret, salt, KEY_LENGTH, SCRYPT_PARAMS);
        if (this.scryptCache.size > 16) this.scryptCache.clear();
        this.scryptCache.set(cacheKey, master);
      }
      return Buffer.from(hkdfSync("sha256", master, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH));
    }

    const rawSecret =
      typeof material.secret === "string"
        ? Buffer.from(material.secret, "utf8")
        : material.secret;
    return Buffer.from(hkdfSync("sha256", rawSecret, salt, `${MAGIC_AAD_PREFIX}${context}`, KEY_LENGTH));
  }

  private getBlindKey(): Buffer {
    if (this.blindKeyCache) return this.blindKeyCache;
    const material = this.ensureKeyMaterial();
    const fixedSalt = Buffer.from("astranavi-fts-blind-salt-v1", "utf8");
    const master =
      material.mode === "scrypt" && typeof material.secret === "string"
        ? scryptSync(material.secret, fixedSalt, KEY_LENGTH, SCRYPT_PARAMS)
        : typeof material.secret === "string"
          ? Buffer.from(material.secret, "utf8")
          : material.secret;
    this.blindKeyCache = Buffer.from(
      hkdfSync("sha256", master, fixedSalt, "astranavi-fts-blind-v1", KEY_LENGTH),
    );
    return this.blindKeyCache;
  }

  /**
   * Derives a deterministic, non-reversible HMAC token safe for FTS5 indexing when
   * SQLite columns are encrypted at rest.
   */
  blindToken(token: string): string {
    const normalized = token.trim().toLowerCase();
    if (!normalized) return "";
    const digest = createHmac("sha256", this.getBlindKey()).update(normalized, "utf8").digest("hex");
    return `bt_${digest.slice(0, 24)}`;
  }

  /** Encrypts `plaintext` into a self-contained authenticated AES-256-GCM envelope. */
  seal(plaintext: Buffer | string, context = "record", explicitSalt?: Buffer): EncryptedEnvelope {
    const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");
    const material = this.ensureKeyMaterial();
    const salt = explicitSalt ?? randomBytes(SALT_LENGTH);
    const iv = randomBytes(IV_LENGTH);
    const key = this.deriveEnvelopeKey(material.mode, salt, context);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(`${MAGIC_AAD_PREFIX}${context}`, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      version: 1,
      alg: "aes-256-gcm",
      kdf: material.mode,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      context,
    };
  }

  /** Decrypts and authenticates an `EncryptedEnvelope` (or JSON string thereof). */
  unseal(envelopeInput: EncryptedEnvelope | string, expectedContext?: string): Buffer {
    const envelope = parseEnvelope(envelopeInput);
    const context = expectedContext ?? envelope.context ?? "record";
    if (expectedContext && envelope.context && envelope.context !== expectedContext) {
      throw new Error(`Encrypted envelope context mismatch: expected "${expectedContext}".`);
    }
    const salt = Buffer.from(envelope.salt, "base64");
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");

    if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
      throw new Error("Invalid encrypted envelope: truncated or malformed cryptographic parameters.");
    }

    const key = this.deriveEnvelopeKey(envelope.kdf, salt, context);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(`${MAGIC_AAD_PREFIX}${context}`, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  /** Encrypts an individual string field (e.g. a SQLite text column) into an authenticated token. */
  sealField(plaintext: string, context = "field"): string {
    if (!this.fieldSalt) {
      this.fieldSalt = randomBytes(SALT_LENGTH);
    }
    const env = this.seal(plaintext, context, this.fieldSalt);
    return `${SEALED_FIELD_PREFIX}${Buffer.from(JSON.stringify(env), "utf8").toString("base64")}`;
  }

  /** Decrypts a field encrypted with `sealField`. */
  unsealField(sealed: string, context = "field"): string {
    if (!sealed.startsWith(SEALED_FIELD_PREFIX)) {
      throw new Error("Expected an encrypted field token.");
    }
    const json = Buffer.from(sealed.slice(SEALED_FIELD_PREFIX.length), "base64").toString("utf8");
    return this.unseal(json, context).toString("utf8");
  }

  isSealedField(value: string): boolean {
    return value.startsWith(SEALED_FIELD_PREFIX);
  }

  /** Registers an open `HerStore` so `rotateKey()` atomically re-seals SQLite columns & blind tokens. */
  registerAttachedStore(store: HerStore): void {
    this.attachedStores.add(store);
  }

  /** Unregisters a closed `HerStore`. */
  unregisterAttachedStore(store: HerStore): void {
    this.attachedStores.delete(store);
  }

  private unsealIfSealed(value: string, context: string): string {
    return this.isSealedField(value) ? this.unsealField(value, context) : value;
  }

  private resolveSafeTarget(name: string): { safeName: string; targetPath: string } {
    const safeName = validateRelativeName(name);
    const targetPath = resolve(this.dataDir, safeName);
    if (!isInside(targetPath, this.dataDir) || targetPath === this.dataDir) {
      throw new Error(`Refused path escape outside EncryptedStore dataDir: "${name}".`);
    }
    return { safeName, targetPath };
  }

  private async assertNotSymlink(path: string): Promise<void> {
    try {
      const st = await lstat(path);
      if (st.isSymbolicLink()) {
        throw new Error(`Refused symlink target "${basename(path)}".`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  private async writeAtomicPrivate(targetPath: string, bytes: Buffer): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await this.assertNotSymlink(targetPath);
    const tmpPath = `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(
        tmpPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow,
        0o600,
      );
      await handle.writeFile(bytes);
      await handle.close();
      handle = null;
      await chmod(tmpPath, 0o600).catch(() => undefined);
      await rename(tmpPath, targetPath);
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Encrypts and atomically writes `name` inside `dataDir` with mode `0o600`. */
  async writeEncrypted(name: string, plaintext: Buffer | string): Promise<void> {
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    const envelope = this.seal(plaintext, safeName);
    const encoded = Buffer.from(JSON.stringify(envelope, null, 2), "utf8");
    await this.writeAtomicPrivate(targetPath, encoded);
  }

  /** Reads and decrypts `name` from `dataDir`, verifying authenticity and context binding. */
  async readEncrypted(name: string): Promise<Buffer> {
    const { safeName, targetPath } = this.resolveSafeTarget(name);
    await this.assertNotSymlink(targetPath);
    const raw = await readFile(targetPath, "utf8");
    return this.unseal(raw, safeName);
  }

  /**
   * Rotates the encryption key/passphrase across all encrypted files in `dataDir` AND
   * all sealed SQLite columns + FTS5 `blindToken` indexes in attached / local `HerStore`
   * databases. Reads and verifies all files and rows with the current key before mutating.
   */
  async rotateKey(
    newKeyOrPassphrase: string | Uint8Array,
    options: { store?: HerStore } = {},
  ): Promise<{ rotatedFiles: number; rotatedStores: number }> {
    if (typeof newKeyOrPassphrase === "string") {
      if (newKeyOrPassphrase.trim().length === 0) {
        throw new Error("EncryptedStore new passphrase cannot be empty or whitespace-only.");
      }
    } else if (newKeyOrPassphrase.length !== KEY_LENGTH) {
      throw new Error(`EncryptedStore new key must be ${KEY_LENGTH} bytes.`);
    }

    this.ensureKeyMaterial();

    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const entries = await readdir(this.dataDir, { withFileTypes: true });
    const pending: { name: string; targetPath: string; plaintext: Buffer }[] = [];
    const memoriesById = new Map<string, Memory>();

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".tmp")) continue;
      const targetPath = join(this.dataDir, entry.name);
      let raw: string;
      try {
        raw = await readFile(targetPath, "utf8");
      } catch {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (
        !isRecord(parsed) ||
        parsed["version"] !== 1 ||
        parsed["alg"] !== "aes-256-gcm" ||
        typeof parsed["ciphertext"] !== "string"
      ) {
        continue;
      }
      const plaintext = this.unseal(raw, entry.name);
      pending.push({ name: entry.name, targetPath, plaintext });
      if (entry.name === "memory.enc") {
        try {
          const memFile = JSON.parse(plaintext.toString("utf8")) as { memories?: unknown };
          if (Array.isArray(memFile.memories)) {
            for (const m of memFile.memories) {
              if (isRecord(m) && typeof m["id"] === "string") {
                memoriesById.set(m["id"], m as unknown as Memory);
              }
            }
          }
        } catch {
          // Non-fatal: fallback uses columns from memory_facts.
        }
      }
    }

    const storesToRotate = new Set<HerStore>();
    for (const s of this.attachedStores) {
      if (s.isOpen) storesToRotate.add(s);
    }
    if (options.store && options.store.isOpen) {
      storesToRotate.add(options.store);
    }

    let tempStore: HerStore | null = null;
    const defaultDbPath = resolve(join(this.dataDir, "her.db"));
    if (
      existsSync(defaultDbPath) &&
      ![...storesToRotate].some(
        (s) => s.filePath !== ":memory:" && resolve(s.filePath) === defaultDbPath,
      )
    ) {
      tempStore = new HerStore(defaultDbPath, { encryptedStore: this });
      storesToRotate.add(tempStore);
    }

    interface StoreRotationSnapshot {
      store: HerStore;
      turns: { id: number; said: string; reply: string }[];
      facts: {
        id: string;
        subject: string;
        field: string;
        value: string;
        text: string;
        quarantineReason: string | null;
        active: boolean;
      }[];
      edges: {
        id: string;
        sourceEntity: string;
        relation: string;
        targetEntity: string;
        namespace: string;
      }[];
      ownerRules: { id: string; text: string }[];
      episodes: { id: number; at: string; activeApp: string; summary: string }[];
      episodeContexts: {
        episodeId: number;
        windowTitle: string;
        fileUri: string;
        calendarEvent: string;
        participantsJson: string;
        transcriptExcerpt: string;
        url: string;
      }[];
      connectorItems: {
        id: string;
        sourceUri: string;
        title: string;
        text: string;
        tagsJson: string;
        metadataJson: string;
      }[];
      screenTimeline: {
        id: number;
        app: string;
        title: string;
        url: string;
        path: string;
      }[];
      actions: { id: number; detail: string }[];
    }

    const storeSnapshots: StoreRotationSnapshot[] = [];

    try {
      for (const store of storesToRotate) {
        const turns = store.hasTable("turns")
          ? store
              .all<{ id: number; said: string; reply: string }>(
                "SELECT id, said, reply FROM turns",
              )
              .map((row) => ({
                id: row.id,
                said: this.unsealIfSealed(row.said, "turn:said"),
                reply: this.unsealIfSealed(row.reply, "turn:reply"),
              }))
          : [];

        const facts = store.hasTable("memory_facts")
          ? store
              .all<{
                id: string;
                subject: string;
                field: string;
                value: string;
                text: string;
                quarantine_reason: string | null;
                valid_until: string | null;
                quarantined: number;
                provenance_class: string;
              }>(
                "SELECT id, subject, field, value, text, quarantine_reason, valid_until, quarantined, provenance_class FROM memory_facts",
              )
              .map((row) => ({
                id: row.id,
                subject: row.subject ? this.unsealIfSealed(row.subject, `fact:${row.id}:subject`) : "",
                field: row.field ? this.unsealIfSealed(row.field, `fact:${row.id}:field`) : "",
                value: row.value ? this.unsealIfSealed(row.value, `fact:${row.id}:value`) : "",
                text: this.unsealIfSealed(row.text, `fact:${row.id}:text`),
                quarantineReason:
                  row.quarantine_reason !== null
                    ? row.quarantine_reason
                      ? this.unsealIfSealed(row.quarantine_reason, `fact:${row.id}:quarantine_reason`)
                      : ""
                    : null,
                active:
                  row.valid_until === null &&
                  row.quarantined === 0 &&
                  row.provenance_class !== "outside_tainted",
              }))
          : [];

        const edges = store.hasTable("memory_edges")
          ? store
              .all<{
                id: string;
                source_entity: string;
                relation: string;
                target_entity: string;
                namespace: string;
              }>("SELECT id, source_entity, relation, target_entity, namespace FROM memory_edges")
              .map((row) => ({
                id: row.id,
                sourceEntity: this.unsealIfSealed(row.source_entity, `edge:${row.id}:source`),
                relation: this.unsealIfSealed(row.relation, `edge:${row.id}:relation`),
                targetEntity: this.unsealIfSealed(row.target_entity, `edge:${row.id}:target`),
                namespace: row.namespace
                  ? this.unsealIfSealed(row.namespace, `edge:${row.id}:namespace`)
                  : "",
              }))
          : [];

        const ownerRules = store.hasTable("owner_rules")
          ? store
              .all<{ id: string; text: string }>("SELECT id, text FROM owner_rules")
              .map((row) => ({
                id: row.id,
                text: this.unsealIfSealed(row.text, `owner_rule:${row.id}:text`),
              }))
          : [];

        const episodes = store.hasTable("episodes")
          ? store
              .all<{ id: number; at: string; active_app: string; summary: string }>(
                "SELECT id, at, active_app, summary FROM episodes",
              )
              .map((row) => ({
                id: row.id,
                at: row.at,
                activeApp: row.active_app,
                summary: this.unsealIfSealed(row.summary, `ep:${row.id}:summary`),
              }))
          : [];

        const episodeContexts = store.hasTable("episode_contexts")
          ? store
              .all<{
                episode_id: number;
                window_title: string;
                file_uri: string;
                calendar_event: string;
                participants_json: string;
                transcript_excerpt: string;
                url: string;
              }>(
                "SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url FROM episode_contexts",
              )
              .map((row) => ({
                episodeId: row.episode_id,
                windowTitle: row.window_title
                  ? this.unsealIfSealed(row.window_title, `ep:${row.episode_id}:window_title`)
                  : "",
                fileUri: row.file_uri
                  ? this.unsealIfSealed(row.file_uri, `ep:${row.episode_id}:file_uri`)
                  : "",
                calendarEvent: row.calendar_event
                  ? this.unsealIfSealed(row.calendar_event, `ep:${row.episode_id}:calendar_event`)
                  : "",
                participantsJson: row.participants_json
                  ? this.unsealIfSealed(row.participants_json, `ep:${row.episode_id}:participants`)
                  : "[]",
                transcriptExcerpt: row.transcript_excerpt
                  ? this.unsealIfSealed(row.transcript_excerpt, `ep:${row.episode_id}:transcript`)
                  : "",
                url: row.url ? this.unsealIfSealed(row.url, `ep:${row.episode_id}:url`) : "",
              }))
          : [];

        const connectorItems = store.hasTable("connector_items")
          ? store
              .all<{
                id: string;
                source_uri: string;
                title: string;
                text: string;
                tags_json: string;
                metadata_json: string;
              }>(
                "SELECT id, source_uri, title, text, tags_json, metadata_json FROM connector_items",
              )
              .map((row) => ({
                id: row.id,
                sourceUri: this.unsealIfSealed(row.source_uri, `conn:${row.id}:source_uri`),
                title: row.title ? this.unsealIfSealed(row.title, `conn:${row.id}:title`) : "",
                text: this.unsealIfSealed(row.text, `conn:${row.id}:text`),
                tagsJson: this.unsealIfSealed(row.tags_json, `conn:${row.id}:tags`),
                metadataJson: this.unsealIfSealed(row.metadata_json, `conn:${row.id}:metadata`),
              }))
          : [];

        const screenTimeline = store.hasTable("screen_timeline")
          ? store
              .all<{ id: number; app: string; title: string; url: string; path: string }>(
                "SELECT id, app, title, url, path FROM screen_timeline",
              )
              .map((row) => ({
                id: row.id,
                app: this.unsealIfSealed(row.app, `st:${row.id}:app`),
                title: row.title ? this.unsealIfSealed(row.title, `st:${row.id}:title`) : "",
                url: row.url ? this.unsealIfSealed(row.url, `st:${row.id}:url`) : "",
                path: row.path ? this.unsealIfSealed(row.path, `st:${row.id}:path`) : "",
              }))
          : [];

        const actions = store.hasTable("actions")
          ? store
              .all<{ id: number; detail: string }>("SELECT id, detail FROM actions")
              .map((row) => ({
                id: row.id,
                detail: this.unsealIfSealed(row.detail, `action:${row.id}:detail`),
              }))
          : [];

        storeSnapshots.push({
          store,
          turns,
          facts,
          edges,
          ownerRules,
          episodes,
          episodeContexts,
          connectorItems,
          screenTimeline,
          actions,
        });
      }

      // Switch active key material ONLY after all existing files and SQLite rows verified cleanly.
      if (typeof newKeyOrPassphrase !== "string") {
        const nextKey = Buffer.from(newKeyOrPassphrase);
        if (this.keyring && this.secretBackendResolution.backend === "os-keyring") {
          try {
            this.keyring.setSecret(this.keyringId(), nextKey);
          } catch (error) {
            throw this.wrapKeyringError(error, detectExistingCiphertextSync(this.dataDir));
          }
        }
        this.scryptCache.clear();
        this.blindKeyCache = null;
        this.fieldSalt = null;
        this.passphrase = null;
        this.rawMasterKey = nextKey;
      } else {
        this.scryptCache.clear();
        this.blindKeyCache = null;
        this.fieldSalt = null;
        this.passphrase = newKeyOrPassphrase;
        this.rawMasterKey = null;
      }

      for (const snap of storeSnapshots) {
        const { store } = snap;
        const hasTurnWords = store.hasTable("turn_words");
        const hasMemoryWords = store.hasTable("memory_words");
        const hasMemoryTrigrams = store.hasTable("memory_trigrams");
        const hasEpisodeWords = store.hasTable("episode_words");
        const hasConnectorWords = store.hasTable("connector_words");

        const contextByEpId = new Map(snap.episodeContexts.map((c) => [c.episodeId, c]));

        store.together(() => {
          for (const turn of snap.turns) {
            store.run(
              "UPDATE turns SET said = ?, reply = ? WHERE id = ?",
              this.sealField(turn.said, "turn:said"),
              this.sealField(turn.reply, "turn:reply"),
              turn.id,
            );
            if (hasTurnWords) {
              store.run("DELETE FROM turn_words WHERE rowid = ?", turn.id);
              const fts = tokenize(`${turn.said} ${turn.reply}`)
                .map((t) => this.blindToken(t))
                .filter(Boolean)
                .join(" ");
              if (fts) {
                store.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", turn.id, fts);
              }
            }
          }

          for (const fact of snap.facts) {
            store.run(
              "UPDATE memory_facts SET subject = ?, field = ?, value = ?, text = ?, quarantine_reason = ? WHERE id = ?",
              fact.subject ? this.sealField(fact.subject, `fact:${fact.id}:subject`) : "",
              fact.field ? this.sealField(fact.field, `fact:${fact.id}:field`) : "",
              fact.value ? this.sealField(fact.value, `fact:${fact.id}:value`) : "",
              this.sealField(fact.text, `fact:${fact.id}:text`),
              fact.quarantineReason
                ? this.sealField(fact.quarantineReason, `fact:${fact.id}:quarantine_reason`)
                : fact.quarantineReason,
              fact.id,
            );
            if (hasMemoryWords) {
              store.run("DELETE FROM memory_words WHERE id = ?", fact.id);
              if (fact.active) {
                const memObj = memoriesById.get(fact.id);
                const rawText = memObj
                  ? searchableText(memObj)
                  : [fact.text, fact.subject, fact.field, fact.value].filter(Boolean).join(" ");
                const fts = tokenize(rawText)
                  .map((t) => this.blindToken(t))
                  .filter(Boolean)
                  .join(" ");
                if (fts) {
                  store.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", fact.id, fts);
                }
              }
            }
            if (hasMemoryTrigrams) {
              store.run("DELETE FROM memory_trigrams WHERE id = ?", fact.id);
            }
          }

          for (const edge of snap.edges) {
            store.run(
              "UPDATE memory_edges SET source_entity = ?, relation = ?, target_entity = ?, namespace = ? WHERE id = ?",
              this.sealField(edge.sourceEntity, `edge:${edge.id}:source`),
              this.sealField(edge.relation, `edge:${edge.id}:relation`),
              this.sealField(edge.targetEntity, `edge:${edge.id}:target`),
              edge.namespace ? this.sealField(edge.namespace, `edge:${edge.id}:namespace`) : "",
              edge.id,
            );
          }

          for (const rule of snap.ownerRules) {
            store.run(
              "UPDATE owner_rules SET text = ? WHERE id = ?",
              this.sealField(rule.text, `owner_rule:${rule.id}:text`),
              rule.id,
            );
          }

          for (const ctx of snap.episodeContexts) {
            store.run(
              `UPDATE episode_contexts
               SET window_title = ?, file_uri = ?, calendar_event = ?, participants_json = ?,
                   transcript_excerpt = ?, url = ?
               WHERE episode_id = ?`,
              ctx.windowTitle
                ? this.sealField(ctx.windowTitle, `ep:${ctx.episodeId}:window_title`)
                : "",
              ctx.fileUri ? this.sealField(ctx.fileUri, `ep:${ctx.episodeId}:file_uri`) : "",
              ctx.calendarEvent
                ? this.sealField(ctx.calendarEvent, `ep:${ctx.episodeId}:calendar_event`)
                : "",
              this.sealField(ctx.participantsJson, `ep:${ctx.episodeId}:participants`),
              ctx.transcriptExcerpt
                ? this.sealField(ctx.transcriptExcerpt, `ep:${ctx.episodeId}:transcript`)
                : "",
              ctx.url ? this.sealField(ctx.url, `ep:${ctx.episodeId}:url`) : "",
              ctx.episodeId,
            );
          }

          for (const ep of snap.episodes) {
            store.run(
              "UPDATE episodes SET summary = ? WHERE id = ?",
              this.sealField(ep.summary, `ep:${ep.id}:summary`),
              ep.id,
            );
            if (hasEpisodeWords) {
              store.run("DELETE FROM episode_words WHERE episode_id = ?", ep.id);
              const ctx = contextByEpId.get(ep.id);
              const participants = ctx ? parseStringArrayJson(ctx.participantsJson) : [];
              const rawText = [
                ep.summary,
                ep.activeApp,
                weekdayToken(ep.at),
                ctx?.windowTitle ?? "",
                ctx?.fileUri ?? "",
                ctx?.calendarEvent ?? "",
                ...participants,
                ctx?.transcriptExcerpt ?? "",
                ctx?.url ?? "",
              ]
                .filter(Boolean)
                .join(" ");
              const words = tokenize(rawText)
                .map((t) => this.blindToken(t))
                .filter(Boolean)
                .join(" ");
              if (words) {
                store.run("INSERT INTO episode_words (episode_id, words) VALUES (?, ?)", ep.id, words);
              }
            }
          }

          for (const item of snap.connectorItems) {
            store.run(
              `UPDATE connector_items
               SET source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?
               WHERE id = ?`,
              this.sealField(item.sourceUri, `conn:${item.id}:source_uri`),
              item.title ? this.sealField(item.title, `conn:${item.id}:title`) : "",
              this.sealField(item.text, `conn:${item.id}:text`),
              this.sealField(item.tagsJson, `conn:${item.id}:tags`),
              this.sealField(item.metadataJson, `conn:${item.id}:metadata`),
              item.id,
            );
            if (hasConnectorWords) {
              store.run("DELETE FROM connector_words WHERE id = ?", item.id);
              const rawForIndex = `${item.title} ${item.text} ${item.sourceUri}`;
              const words = tokenize(rawForIndex)
                .map((t) => this.blindToken(t))
                .filter(Boolean)
                .join(" ");
              if (words) {
                store.run("INSERT INTO connector_words (id, words) VALUES (?, ?)", item.id, words);
              }
            }
          }

          for (const st of snap.screenTimeline) {
            store.run(
              "UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ? WHERE id = ?",
              this.sealField(st.app, `st:${st.id}:app`),
              st.title ? this.sealField(st.title, `st:${st.id}:title`) : "",
              st.url ? this.sealField(st.url, `st:${st.id}:url`) : "",
              st.path ? this.sealField(st.path, `st:${st.id}:path`) : "",
              st.id,
            );
          }

          for (const act of snap.actions) {
            store.run(
              "UPDATE actions SET detail = ? WHERE id = ?",
              this.sealField(act.detail, `action:${act.id}:detail`),
              act.id,
            );
          }
        });
        store.vacuum();
      }

      for (const item of pending) {
        const reWrapped = this.seal(item.plaintext, item.name);
        await this.writeAtomicPrivate(
          item.targetPath,
          Buffer.from(JSON.stringify(reWrapped, null, 2), "utf8"),
        );
      }

      return { rotatedFiles: pending.length, rotatedStores: storeSnapshots.length };
    } finally {
      if (tempStore && tempStore.isOpen) {
        tempStore.close();
      }
    }
  }
}
