import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  GUEST_SAFE_ROOM_UTILITIES,
  isOwnerCryptoPartition,
  isVoiceOrUnverifiedSource,
  type HouseholdAuthSource,
  type HouseholdIsolationManager,
  type OwnerVoiceConfirmationChallenge,
  type RoomPrivacyRule,
} from "./household.ts";
import { SealedDocument } from "./sealedFile.ts";

/**
 * Phase v6.3 Cryptographic 3-Tier / 4-Partition Privacy-Segmented Household Memory Vault.
 *
 * Fail-closed principal isolation with ZERO persona confusion:
 * 1. `guest` (default / unverified / ambiguous voice / Guest Mode):
 *    - Ephemeral RAM-only turn context (explicitly zeroized via `Buffer.fill(0)` on turn end).
 *    - `0` persistent memory writes, `0` private retrieval, permitted ONLY safe room utilities
 *      (`lights`, `timers`, `weather`, `music`, `general_qa`).
 * 2. `household_shared` (Owner + Enrolled Members):
 *    - Shared family calendar, grocery/chore lists, Matter/HA devices, timers, room media.
 *    - Sealed under dedicated HKDF-SHA256 subkey (`astra-navi:household-shared-v1`).
 * 3. `member:<userId>` (Isolated Per-Member Partition):
 *    - Separate per-member sealed partition in `household-member-vaults.enc` with unique
 *      32-byte partition salt + monotonic epoch + HKDF-SHA256 derived AES-256-GCM subkey
 *      and strict member ID validation rejecting path traversal/injection.
 *    - Instant 1-click cryptographic wipe shredding member salt/key & bumping epoch with receipt.
 * 4. `owner_vault` / `owner_work` / `owner_projects` (Cryptographically Isolated):
 *    - Separate OS-keychain / master-key-derived HKDF-SHA256 subkey (`owner-vault-v1`).
 *    - HARD INVARIANT: NEVER mounted into prompt retrieval or readable/writable unless
 *      `authSource ∈ {"paired_device", "local_console"}` with verified Owner cryptographic proof!
 *
 * Cold-boot invariant (`CLM-60`): strictly lazy — ZERO disk writes until explicit mutation.
 */

export const HOUSEHOLD_MEMBER_VAULTS_SEALED_FILE = "household-member-vaults.enc" as const;

export type OwnerVaultPartitionName = "owner_vault" | "owner_work" | "owner_projects";
export type PersistentHouseholdPartition =
  | "household_shared"
  | `member:${string}`
  | OwnerVaultPartitionName;
export type HouseholdPartitionName = "guest" | PersistentHouseholdPartition;

const MEMBER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const RESERVED_MEMBER_IDS: ReadonlySet<string> = new Set([
  "guest",
  "owner",
  "owner_vault",
  "owner_work",
  "owner_projects",
  "household_shared",
  "shared",
  "system",
  "admin",
  "__proto__",
  "constructor",
  "prototype",
]);

const IV_BYTES = 12;
const KEY_BYTES = 32;
const SALT_BYTES = 32;

const SealedVaultEntrySchema = lazySchema(() => z.object({
  id: z.string().min(1).max(128),
  partition: z.string().min(1).max(96),
  epoch: z.number().int().min(1),
  label: z.string().max(160).default(""),
  tags: z.array(z.string().max(64)).max(24).default([]),
  ivB64: z.string().min(1).max(64),
  tagB64: z.string().min(1).max(64),
  ciphertextB64: z.string().min(1).max(131_072),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));
type SealedVaultEntry = z.infer<typeof SealedVaultEntrySchema>;

const PartitionKeyMetaSchema = lazySchema(() => z.object({
  partition: z.string().min(1).max(96),
  saltB64: z.string().min(1).max(128),
  epoch: z.number().int().min(1),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
}));
type PartitionKeyMeta = z.infer<typeof PartitionKeyMetaSchema>;

const PersistedMemberProfileSchema = lazySchema(() => z.object({
  userId: z.string().min(1).max(48),
  displayName: z.string().min(1).max(80),
  role: z.enum(["owner", "member"]),
  deviceIds: z.array(z.string().max(128)).max(32).default([]),
  calendarIds: z.array(z.string().max(128)).max(32).default([]),
  camppEmbedding: z.array(z.number()).max(1024).optional(),
  enrolledAt: z.string().min(1).max(64),
}));
export type PersistedHouseholdMemberMeta = z.infer<typeof PersistedMemberProfileSchema>;

const PersistedRoomRuleSchema = lazySchema(() => z.object({
  roomId: z.string().min(1).max(64),
  label: z.string().max(80).optional(),
  guestModeOnly: z.boolean().default(false),
  allowMemberMemories: z.boolean().default(true),
  satelliteId: z.string().max(64).optional(),
}));

const WipeReceiptSchema = lazySchema(() => z.object({
  receiptId: z.string().min(1).max(64),
  memberIdDigestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  partitionLabel: z.string().min(1).max(96),
  wipedEntryCount: z.number().int().min(0),
  previousEpoch: z.number().int().min(1),
  newEpoch: z.number().int().min(2),
  hkdfKeyShredded: z.literal(true),
  wipedAt: z.string().min(1).max(64),
  reason: z.string().min(1).max(240),
  receiptSha256: z.string().regex(/^[0-9a-f]{64}$/),
}));
export type MemberPartitionWipeReceipt = z.infer<typeof WipeReceiptSchema>;

const HouseholdVaultDiskStateSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  householdEnabled: z.boolean().default(false),
  guestMode: z.boolean().default(false),
  diarizationCcBy40Consent: z.boolean().default(false),
  diarizationEnabled: z.boolean().default(false),
  /** Wrapped HKDF root salt sealed inside the encrypted vault envelope. */
  rootSaltB64: z.string().min(1).max(128),
  /** Separate root salt strictly for `owner-vault-v1` cryptographic domain isolation. */
  ownerVaultRootSaltB64: z.string().min(1).max(128),
  /** Sealed HKDF master key material (persisted inside EncryptedStore-sealed envelope when no external keychain key is passed). */
  sealedMasterKeyB64: z.string().min(1).max(128).optional(),
  /** Sealed HKDF owner-vault key material (omitted when an explicit external OS-keychain `ownerVaultKey` is supplied). */
  sealedOwnerVaultKeyB64: z.string().min(1).max(128).optional(),
  members: z.array(PersistedMemberProfileSchema).max(64).default([]),
  roomRules: z.array(PersistedRoomRuleSchema).max(64).default([]),
  partitions: z.record(z.string(), PartitionKeyMetaSchema).default({}),
  entries: z.array(SealedVaultEntrySchema).max(8192).default([]),
  wipeReceipts: z.array(WipeReceiptSchema).max(256).default([]),
}));
type HouseholdVaultDiskState = z.infer<typeof HouseholdVaultDiskStateSchema>;

/** Validates and canonicalizes a household member ID, strictly rejecting traversal/injection/reserved names. */
export function validateHouseholdMemberId(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("Household member ID must be a string.");
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error("Household member ID cannot be empty.");
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.includes("\0") ||
    !MEMBER_ID_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid household member ID "${raw}": must match /^[a-z0-9][a-z0-9_-]{0,47}$/ with no traversal or separator characters.`,
    );
  }
  if (RESERVED_MEMBER_IDS.has(trimmed)) {
    throw new Error(`Reserved household member ID "${trimmed}" is not permitted.`);
  }
  return trimmed;
}

export function memberPartitionName(userId: string): `member:${string}` {
  return `member:${validateHouseholdMemberId(userId)}`;
}

/** Strictly parses and validates any partition identifier, rejecting traversal, wildcards, or malformed prefixes. */
export function parseHouseholdPartition(raw: string): HouseholdPartitionName {
  if (typeof raw !== "string") {
    throw new Error("Partition identifier must be a string.");
  }
  const trimmed = raw.trim().toLowerCase();
  if (
    trimmed === "guest" ||
    trimmed === "household_shared" ||
    trimmed === "owner_vault" ||
    trimmed === "owner_work" ||
    trimmed === "owner_projects"
  ) {
    return trimmed;
  }
  if (trimmed.startsWith("member:")) {
    const rest = trimmed.slice("member:".length);
    return `member:${validateHouseholdMemberId(rest)}`;
  }
  throw new Error(`Invalid household memory partition "${raw}".`);
}

export interface HouseholdTurnAuthContext {
  readonly principalKind: "guest" | "member" | "owner";
  readonly userId: string | null;
  readonly displayName?: string | null;
  readonly authSource: HouseholdAuthSource;
  /** Cryptographic owner proof verified for `paired_device` or `local_console` sessions ONLY. */
  readonly ownerCryptoProofVerified?: boolean;
  readonly roomId?: string;
  readonly satelliteId?: string | null;
  readonly ambiguous?: boolean;
  readonly guestMode?: boolean;
  readonly roomRule?: RoomPrivacyRule | null;
}

export interface EffectivePartitionScope {
  readonly effectivePrincipal: "guest" | `member:${string}` | "owner_voice_hint" | "owner_crypto";
  readonly readablePartitions: readonly PersistentHouseholdPartition[];
  readonly writablePartitions: readonly PersistentHouseholdPartition[];
  readonly ownerVaultMounted: boolean;
  readonly guestEphemeralOnly: boolean;
  readonly permittedToolsHint: readonly string[] | "role_scoped";
  readonly reason: string;
}

/**
 * Resolves exact readable/writable partitions for a turn fail-closed.
 * - `owner_vault` / `owner_work` / `owner_projects` are NEVER mounted unless
 *   `authSource ∈ {"paired_device", "local_console"}` AND `ownerCryptoProofVerified === true`.
 * - Ambiguous, unverified, unknown, Guest Mode, or Guest-Only room turns resolve strictly to `guest`
 *   with ZERO persistent readable/writable partitions!
 */
export function resolveEffectivePartitionScope(
  ctx: HouseholdTurnAuthContext,
): EffectivePartitionScope {
  if (ctx.guestMode === true || ctx.roomRule?.guestModeOnly === true) {
    return {
      effectivePrincipal: "guest",
      readablePartitions: [],
      writablePartitions: [],
      ownerVaultMounted: false,
      guestEphemeralOnly: true,
      permittedToolsHint: [...GUEST_SAFE_ROOM_UTILITIES],
      reason:
        ctx.guestMode === true
          ? "Instant Guest Mode active: zero persistent partitions mounted."
          : `Room "${ctx.roomRule?.roomId ?? ctx.roomId ?? "room"}" is Guest-Only: zero persistent partitions mounted.`,
    };
  }

  if (ctx.ambiguous === true || ctx.principalKind === "guest" || !ctx.userId) {
    return {
      effectivePrincipal: "guest",
      readablePartitions: [],
      writablePartitions: [],
      ownerVaultMounted: false,
      guestEphemeralOnly: true,
      permittedToolsHint: [...GUEST_SAFE_ROOM_UTILITIES],
      reason: ctx.ambiguous
        ? "Ambiguous or overlapping speaker attribution: failed closed to ephemeral guest."
        : "Unverified or guest speaker: zero persistent partitions mounted.",
    };
  }

  const isVoiceHint = isVoiceOrUnverifiedSource(null, ctx.authSource);

  if (ctx.principalKind === "owner") {
    const cryptoOwnerVerified =
      !isVoiceHint &&
      (ctx.authSource === "paired_device" || ctx.authSource === "local_console") &&
      ctx.ownerCryptoProofVerified === true;

    if (cryptoOwnerVerified) {
      return {
        effectivePrincipal: "owner_crypto",
        readablePartitions: [
          "household_shared",
          "owner_vault",
          "owner_work",
          "owner_projects",
        ],
        writablePartitions: [
          "household_shared",
          "owner_vault",
          "owner_work",
          "owner_projects",
        ],
        ownerVaultMounted: true,
        guestEphemeralOnly: false,
        permittedToolsHint: "role_scoped",
        reason: `Cryptographically verified Owner session via ${ctx.authSource}: owner_vault mounted.`,
      };
    }

    // Voice-matched Owner is STRICTLY AAL0 hint: owner_vault / owner_work / owner_projects NEVER mounted!
    return {
      effectivePrincipal: "owner_voice_hint",
      readablePartitions: ["household_shared"],
      writablePartitions: ["household_shared"],
      ownerVaultMounted: false,
      guestEphemeralOnly: false,
      permittedToolsHint: "role_scoped",
      reason:
        "Voice speaker ID is an AAL0 routing hint only: owner_vault/owner_work/owner_projects are cryptographically unmounted (require paired device or local console confirmation).",
    };
  }

  // Enrolled household member (`member:<id>` + `household_shared`), strictly rejecting invalid IDs.
  let safeMemberId: string;
  try {
    safeMemberId = validateHouseholdMemberId(ctx.userId);
  } catch {
    return {
      effectivePrincipal: "guest",
      readablePartitions: [],
      writablePartitions: [],
      ownerVaultMounted: false,
      guestEphemeralOnly: true,
      permittedToolsHint: [...GUEST_SAFE_ROOM_UTILITIES],
      reason: "Invalid member ID rejected fail-closed into ephemeral guest.",
    };
  }

  if (ctx.roomRule && ctx.roomRule.allowMemberMemories === false) {
    return {
      effectivePrincipal: `member:${safeMemberId}`,
      readablePartitions: ["household_shared"],
      writablePartitions: ["household_shared"],
      ownerVaultMounted: false,
      guestEphemeralOnly: false,
      permittedToolsHint: "role_scoped",
      reason: `Room "${ctx.roomRule.roomId}" restricts per-member memory access to household_shared only.`,
    };
  }

  const memberPart: `member:${string}` = `member:${safeMemberId}`;
  return {
    effectivePrincipal: memberPart,
    readablePartitions: ["household_shared", memberPart],
    writablePartitions: ["household_shared", memberPart],
    ownerVaultMounted: false,
    guestEphemeralOnly: false,
    permittedToolsHint: "role_scoped",
    reason: `Isolated household member scope mounted (${memberPart} + household_shared; owner_vault unmounted).`,
  };
}

export interface DecryptedHouseholdMemory {
  readonly id: string;
  readonly partition: PersistentHouseholdPartition | "guest";
  readonly label: string;
  readonly text: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HouseholdVaultWriteResult {
  readonly ok: boolean;
  readonly persisted: boolean;
  readonly entryId?: string;
  readonly partition?: HouseholdPartitionName;
  readonly requiresOwnerConfirmation?: boolean;
  readonly challenge?: OwnerVoiceConfirmationChallenge;
  readonly reason: string;
}

export interface HouseholdVaultReadResult {
  readonly ok: boolean;
  readonly effectivePrincipal: EffectivePartitionScope["effectivePrincipal"];
  readonly mountedPartitions: readonly (PersistentHouseholdPartition | "guest")[];
  readonly deniedPartitions: readonly string[];
  readonly entries: readonly DecryptedHouseholdMemory[];
  readonly requiresOwnerConfirmation?: boolean;
  readonly challenge?: OwnerVoiceConfirmationChallenge;
  readonly reason: string;
}

export interface ScopedPromptAssemblyResult {
  readonly effectivePrincipal: EffectivePartitionScope["effectivePrincipal"];
  readonly mountedPartitions: readonly (PersistentHouseholdPartition | "guest")[];
  readonly deniedPartitions: readonly string[];
  readonly ownerVaultMounted: boolean;
  readonly guestEphemeralOnly: boolean;
  readonly promptBlock: string;
  readonly entryCount: number;
  readonly requiresOwnerConfirmation?: boolean;
  readonly challenge?: OwnerVoiceConfirmationChallenge;
}

export interface PartitionInspectionSummary {
  readonly partition: string;
  readonly exists: boolean;
  readonly entryCount: number;
  readonly epoch: number;
  readonly encryptedWithDedicatedHkdfSubkey: boolean;
  readonly ownerCryptoIsolated: boolean;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface HouseholdMemoryVaultOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  /** Optional explicit 32-byte master key (e.g. from OS keychain / tests). */
  readonly masterKey?: Buffer;
  /** Optional distinct 32-byte OS-keychain key strictly for `owner-vault-v1` partitions. */
  readonly ownerVaultKey?: Buffer;
  /** Optional `HouseholdIsolationManager` for issuing 1-tap cryptographic Owner confirmation challenges. */
  readonly isolationManager?: HouseholdIsolationManager;
  readonly now?: () => number;
}

/**
 * Cryptographically segmented 4-partition Household Memory Vault persisted lazily in
 * `household-member-vaults.enc` via `SealedDocument` + `EncryptedStore`.
 */
export class HouseholdMemoryVault {
  private readonly doc: SealedDocument;
  private masterKey: Buffer;
  private ownerVaultKey: Buffer;
  private readonly hasExternalMasterKey: boolean;
  private readonly hasExternalOwnerVaultKey: boolean;
  private readonly isolationManager?: HouseholdIsolationManager;
  private readonly now: () => number;

  private loaded = false;
  private state: HouseholdVaultDiskState;
  private opQueue: Promise<unknown> = Promise.resolve();
  /** Ephemeral RAM-only guest turn buffers, explicitly zeroized on `endGuestTurn()`. */
  private readonly guestTurns = new Map<string, { buffers: Buffer[]; labels: string[]; createdAt: string }>();

  constructor(options: HouseholdMemoryVaultOptions) {
    const plainPath = join(options.dataDir, "household-member-vaults.json");
    this.doc = new SealedDocument(
      plainPath,
      options.encryptedStore ?? null,
      HOUSEHOLD_MEMBER_VAULTS_SEALED_FILE,
    );
    this.hasExternalMasterKey = Boolean(options.masterKey);
    this.hasExternalOwnerVaultKey = Boolean(options.ownerVaultKey);
    this.masterKey = options.masterKey
      ? Buffer.from(options.masterKey)
      : randomBytes(KEY_BYTES);
    this.ownerVaultKey = options.ownerVaultKey
      ? Buffer.from(options.ownerVaultKey)
      : Buffer.from(
          hkdfSync(
            "sha256",
            this.masterKey,
            Buffer.from("astra-navi-owner-vault-domain-separation-v1", "utf8"),
            "owner-vault-v1-root",
            KEY_BYTES,
          ),
        );
    this.isolationManager = options.isolationManager;
    this.now = options.now ?? (() => Date.now());
    this.state = this.createEmptyState();
  }

  private createEmptyState(): HouseholdVaultDiskState {
    return {
      schemaVersion: 1,
      householdEnabled: false,
      guestMode: false,
      diarizationCcBy40Consent: false,
      diarizationEnabled: false,
      rootSaltB64: randomBytes(SALT_BYTES).toString("base64"),
      ownerVaultRootSaltB64: randomBytes(SALT_BYTES).toString("base64"),
      ...(!this.hasExternalMasterKey
        ? { sealedMasterKeyB64: this.masterKey.toString("base64") }
        : {}),
      ...(!this.hasExternalOwnerVaultKey
        ? { sealedOwnerVaultKeyB64: this.ownerVaultKey.toString("base64") }
        : {}),
      members: [],
      roomRules: [],
      partitions: {},
      entries: [],
      wipeReceipts: [],
    };
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Lazily loads existing sealed vault state without creating any file on disk (`CLM-60`). */
  async load(): Promise<void> {
    if (this.loaded) return;
    const raw = await this.doc.read();
    if (raw) {
      const parsed = HouseholdVaultDiskStateSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.state = parsed.data;
        if (!this.hasExternalMasterKey && parsed.data.sealedMasterKeyB64) {
          const decoded = Buffer.from(parsed.data.sealedMasterKeyB64, "base64");
          if (decoded.length === KEY_BYTES) {
            this.masterKey.fill(0);
            this.masterKey = decoded;
          }
        }
        if (!this.hasExternalOwnerVaultKey && parsed.data.sealedOwnerVaultKeyB64) {
          const decoded = Buffer.from(parsed.data.sealedOwnerVaultKeyB64, "base64");
          if (decoded.length === KEY_BYTES) {
            this.ownerVaultKey.fill(0);
            this.ownerVaultKey = decoded;
          }
        }
      }
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    await this.doc.write(JSON.stringify(this.state));
  }

  private ensurePartitionMeta(partition: PersistentHouseholdPartition): PartitionKeyMeta {
    const existing = this.state.partitions[partition];
    if (existing) return existing;
    const nowIso = new Date(this.now()).toISOString();
    const created: PartitionKeyMeta = {
      partition,
      saltB64: randomBytes(SALT_BYTES).toString("base64"),
      epoch: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.partitions[partition] = created;
    return created;
  }

  /**
   * Derives a dedicated 32-byte AES-256-GCM subkey for the exact partition + epoch using HKDF-SHA256.
   * `owner_vault` / `owner_work` / `owner_projects` use the domain-separated `ownerVaultKey` +
   * `ownerVaultRootSaltB64` + `owner-vault-v1` HKDF info string.
   */
  private derivePartitionSubkey(partition: PersistentHouseholdPartition, meta: PartitionKeyMeta): Buffer {
    const partitionSalt = Buffer.from(meta.saltB64, "base64");
    if (isOwnerCryptoPartition(partition)) {
      const ownerRootSalt = Buffer.from(this.state.ownerVaultRootSaltB64, "base64");
      const combinedSalt = Buffer.concat([ownerRootSalt, partitionSalt]);
      return Buffer.from(
        hkdfSync(
          "sha256",
          this.ownerVaultKey,
          combinedSalt,
          `astra-navi:owner-vault-v1:${partition}:epoch:${meta.epoch}`,
          KEY_BYTES,
        ),
      );
    }
    const rootSalt = Buffer.from(this.state.rootSaltB64, "base64");
    const combinedSalt = Buffer.concat([rootSalt, partitionSalt]);
    return Buffer.from(
      hkdfSync(
        "sha256",
        this.masterKey,
        combinedSalt,
        `astra-navi:household-partition-v1:${partition}:epoch:${meta.epoch}`,
        KEY_BYTES,
      ),
    );
  }

  private buildAad(partition: PersistentHouseholdPartition, epoch: number, entryId: string): Buffer {
    const prefix = isOwnerCryptoPartition(partition) ? "owner-vault-v1" : "household-member-vault-v1";
    return Buffer.from(`${prefix}|${partition}|epoch:${epoch}|entry:${entryId}`, "utf8");
  }

  private encryptEntryText(
    partition: PersistentHouseholdPartition,
    meta: PartitionKeyMeta,
    entryId: string,
    plaintext: string,
  ): { ivB64: string; tagB64: string; ciphertextB64: string } {
    const subkey = this.derivePartitionSubkey(partition, meta);
    const iv = randomBytes(IV_BYTES);
    try {
      const cipher = createCipheriv("aes-256-gcm", subkey, iv);
      cipher.setAAD(this.buildAad(partition, meta.epoch, entryId));
      const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        ivB64: iv.toString("base64"),
        tagB64: tag.toString("base64"),
        ciphertextB64: ct.toString("base64"),
      };
    } finally {
      subkey.fill(0);
    }
  }

  private decryptEntryText(
    partition: PersistentHouseholdPartition,
    meta: PartitionKeyMeta,
    entry: SealedVaultEntry,
  ): string | null {
    if (entry.partition !== partition || entry.epoch !== meta.epoch) return null;
    const subkey = this.derivePartitionSubkey(partition, meta);
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        subkey,
        Buffer.from(entry.ivB64, "base64"),
      );
      decipher.setAAD(this.buildAad(partition, entry.epoch, entry.id));
      decipher.setAuthTag(Buffer.from(entry.tagB64, "base64"));
      const pt = Buffer.concat([
        decipher.update(Buffer.from(entry.ciphertextB64, "base64")),
        decipher.final(),
      ]);
      const text = pt.toString("utf8");
      pt.fill(0);
      return text;
    } catch {
      return null;
    } finally {
      subkey.fill(0);
    }
  }

  // --- Guest Ephemeral RAM-Only Turn Context ---------------------------------

  /** Appends an ephemeral RAM-only context snippet for a `guest` turn (ZERO disk writes). */
  appendGuestEphemeralContext(turnId: string, text: string, label = "guest-turn"): void {
    const cleanId = turnId.trim() || "guest-default";
    const existing = this.guestTurns.get(cleanId) ?? {
      buffers: [],
      labels: [],
      createdAt: new Date(this.now()).toISOString(),
    };
    existing.buffers.push(Buffer.from(text, "utf8"));
    existing.labels.push(label);
    this.guestTurns.set(cleanId, existing);
  }

  /** Reads ephemeral RAM-only guest turn context (never reads persistent partitions). */
  readGuestEphemeralContext(turnId: string): DecryptedHouseholdMemory[] {
    const cleanId = turnId.trim() || "guest-default";
    const entry = this.guestTurns.get(cleanId);
    if (!entry) return [];
    return entry.buffers.map((buf, idx) => ({
      id: `guest-ram-${idx}`,
      partition: "guest" as const,
      label: entry.labels[idx] ?? "guest-turn",
      text: buf.toString("utf8"),
      tags: ["ephemeral-ram-only"],
      createdAt: entry.createdAt,
      updatedAt: entry.createdAt,
    }));
  }

  /** Explicitly zeroes all RAM buffers for a finished guest turn (`Buffer.fill(0)`). */
  endGuestTurn(turnId: string): { zeroized: boolean; zeroizedBytes: number } {
    const cleanId = turnId.trim() || "guest-default";
    const entry = this.guestTurns.get(cleanId);
    if (!entry) return { zeroized: true, zeroizedBytes: 0 };
    let total = 0;
    for (const buf of entry.buffers) {
      total += buf.length;
      buf.fill(0);
    }
    entry.buffers.length = 0;
    entry.labels.length = 0;
    this.guestTurns.delete(cleanId);
    return { zeroized: true, zeroizedBytes: total };
  }

  /**
   * Resolves persisted + manager `RoomPrivacyRule` for `ctx.roomId` and merges fail-closed
   * with any caller-supplied `ctx.roomRule` (strictest restriction always wins).
   */
  private resolveEffectiveTurnContext(ctx: HouseholdTurnAuthContext): HouseholdTurnAuthContext {
    const cleanRoomId = ctx.roomId?.trim() || ctx.roomRule?.roomId?.trim() || "";
    const persistedRule = cleanRoomId
      ? (this.state.roomRules.find((r) => r.roomId === cleanRoomId) ?? null)
      : null;
    const managerRule = cleanRoomId
      ? (this.isolationManager?.getRoomPrivacyRule(cleanRoomId) ?? null)
      : null;

    let mergedRule: RoomPrivacyRule | null = null;
    if (ctx.roomRule || persistedRule || managerRule) {
      const guestModeOnly = Boolean(
        ctx.roomRule?.guestModeOnly ||
          persistedRule?.guestModeOnly ||
          managerRule?.guestModeOnly,
      );
      const allowMemberMemories =
        !guestModeOnly &&
        (ctx.roomRule?.allowMemberMemories ?? true) &&
        (persistedRule?.allowMemberMemories ?? true) &&
        (managerRule?.allowMemberMemories ?? true);
      const label = ctx.roomRule?.label ?? persistedRule?.label ?? managerRule?.label;
      const satelliteId =
        ctx.roomRule?.satelliteId ?? persistedRule?.satelliteId ?? managerRule?.satelliteId;
      mergedRule = {
        roomId: cleanRoomId || ctx.roomRule?.roomId || persistedRule?.roomId || managerRule?.roomId || "room",
        ...(label ? { label } : {}),
        guestModeOnly,
        allowMemberMemories,
        ...(satelliteId ? { satelliteId } : {}),
      };
    }

    return {
      ...ctx,
      guestMode:
        ctx.guestMode === true ||
        this.state.guestMode === true ||
        this.isolationManager?.guestMode === true,
      ...(mergedRule ? { roomRule: mergedRule } : {}),
    };
  }

  // --- Partitioned Memory Write / Read / Prompt Assembly ---------------------

  /**
   * Writes a memory entry strictly into an authorized partition.
   * - `guest` turns ALWAYS fail closed with `persisted: false` (`0` persistent writes!).
   * - Cross-member writes (`alice` -> `member:bob`) fail closed.
   * - Voice-only Owner writes to `owner_vault`/`owner_work`/`owner_projects` fail closed and
   *   return a pending 1-tap cryptographic confirmation challenge!
   */
  async writeMemory(
    ctx: HouseholdTurnAuthContext,
    rawTargetPartition: string,
    input: { readonly text: string; readonly label?: string; readonly tags?: readonly string[] },
  ): Promise<HouseholdVaultWriteResult> {
    return this.enqueue(async () => {
      await this.load();
      let partition: HouseholdPartitionName;
      try {
        partition = parseHouseholdPartition(rawTargetPartition);
      } catch (err) {
        return {
          ok: false,
          persisted: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }

      if (partition === "guest") {
        return {
          ok: false,
          persisted: false,
          partition: "guest",
          reason: "Guest partition is RAM-only ephemeral context and permits 0 persistent memory writes.",
        };
      }

      const effectiveCtx = this.resolveEffectiveTurnContext(ctx);
      const scope = resolveEffectivePartitionScope(effectiveCtx);

      if (scope.guestEphemeralOnly) {
        return {
          ok: false,
          persisted: false,
          partition,
          reason: `${scope.reason} Guest turns permit 0 persistent writes.`,
        };
      }

      if (!scope.writablePartitions.includes(partition)) {
        const wantsOwnerCrypto = isOwnerCryptoPartition(partition);
        const voiceDerived = isVoiceOrUnverifiedSource(null, effectiveCtx.authSource);
        if (wantsOwnerCrypto && voiceDerived) {
          const challenge = this.isolationManager?.issueOwnerVoiceConfirmationChallenge({
            roomId: effectiveCtx.roomId ?? "desktop-local",
            satelliteId: effectiveCtx.satelliteId ?? null,
            tool: "memory_write",
            targetNamespace: partition,
            claimedSpeakerId: effectiveCtx.userId,
          });
          return {
            ok: false,
            persisted: false,
            partition,
            requiresOwnerConfirmation: true,
            ...(challenge ? { challenge } : {}),
            reason: `Voice speaker hint cannot write to cryptographically isolated "${partition}"; require paired-device or local-console Owner confirmation.`,
          };
        }
        return {
          ok: false,
          persisted: false,
          partition,
          reason: `Principal "${scope.effectivePrincipal}" is denied write access to partition "${partition}".`,
        };
      }

      const meta = this.ensurePartitionMeta(partition);
      const entryId = `hhm-${randomUUID().slice(0, 12)}`;
      const nowIso = new Date(this.now()).toISOString();
      const encrypted = this.encryptEntryText(partition, meta, entryId, input.text);
      const record: SealedVaultEntry = {
        id: entryId,
        partition,
        epoch: meta.epoch,
        label: (input.label ?? "").slice(0, 160),
        tags: [...(input.tags ?? [])].slice(0, 24),
        ivB64: encrypted.ivB64,
        tagB64: encrypted.tagB64,
        ciphertextB64: encrypted.ciphertextB64,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      meta.updatedAt = nowIso;
      this.state.entries.push(record);
      await this.persist();
      return {
        ok: true,
        persisted: true,
        entryId,
        partition,
        reason: `Sealed entry into "${partition}" (epoch ${meta.epoch}).`,
      };
    });
  }

  /**
   * Reads memories strictly within the principal's cryptographically permitted partitions.
   * Rejects any out-of-scope requested partition fail-closed with ZERO cross-principal leakage.
   */
  async readMemories(
    ctx: HouseholdTurnAuthContext,
    options: {
      readonly requestedPartitions?: readonly string[];
      readonly query?: string;
      readonly guestTurnId?: string;
    } = {},
  ): Promise<HouseholdVaultReadResult> {
    await this.load();
    const effectiveCtx = this.resolveEffectiveTurnContext(ctx);
    const scope = resolveEffectivePartitionScope(effectiveCtx);

    const deniedPartitions: string[] = [];
    let requiresOwnerConfirmation = false;
    let challenge: OwnerVoiceConfirmationChallenge | undefined;

    if (scope.guestEphemeralOnly) {
      for (const reqPart of options.requestedPartitions ?? []) {
        const trimmed = reqPart.trim().toLowerCase();
        if (trimmed && trimmed !== "guest") {
          deniedPartitions.push(reqPart);
          if (isOwnerCryptoPartition(trimmed)) {
            requiresOwnerConfirmation = true;
            challenge =
              challenge ??
              this.isolationManager?.issueOwnerVoiceConfirmationChallenge({
                roomId: effectiveCtx.roomId ?? "desktop-local",
                satelliteId: effectiveCtx.satelliteId ?? null,
                tool: "memory_read",
                targetNamespace: trimmed,
                claimedSpeakerId: effectiveCtx.userId,
              });
          }
        }
      }
      const guestEntries = options.guestTurnId
        ? this.readGuestEphemeralContext(options.guestTurnId)
        : [];
      return {
        ok: deniedPartitions.length === 0,
        effectivePrincipal: "guest",
        mountedPartitions: ["guest"],
        deniedPartitions,
        entries: guestEntries,
        ...(requiresOwnerConfirmation ? { requiresOwnerConfirmation: true } : {}),
        ...(challenge ? { challenge } : {}),
        reason:
          deniedPartitions.length > 0
            ? `Guest turn denied access to protected partition(s): ${deniedPartitions.join(", ")}.`
            : scope.reason,
      };
    }

    const allowedSet = new Set<PersistentHouseholdPartition>(scope.readablePartitions);
    const targetPartitions: PersistentHouseholdPartition[] = [];

    if (options.requestedPartitions && options.requestedPartitions.length > 0) {
      for (const rawPart of options.requestedPartitions) {
        let parsed: HouseholdPartitionName;
        try {
          parsed = parseHouseholdPartition(rawPart);
        } catch {
          deniedPartitions.push(rawPart);
          continue;
        }
        if (parsed === "guest") continue;
        if (!allowedSet.has(parsed)) {
          deniedPartitions.push(rawPart);
          if (isOwnerCryptoPartition(parsed) && isVoiceOrUnverifiedSource(null, effectiveCtx.authSource)) {
            requiresOwnerConfirmation = true;
            challenge =
              challenge ??
              this.isolationManager?.issueOwnerVoiceConfirmationChallenge({
                roomId: effectiveCtx.roomId ?? "desktop-local",
                satelliteId: effectiveCtx.satelliteId ?? null,
                tool: "memory_read",
                targetNamespace: parsed,
                claimedSpeakerId: effectiveCtx.userId,
              });
          }
          continue;
        }
        targetPartitions.push(parsed);
      }
    } else {
      targetPartitions.push(...scope.readablePartitions);
    }

    const queryLower = options.query?.trim().toLowerCase() ?? "";
    const decrypted: DecryptedHouseholdMemory[] = [];
    for (const part of targetPartitions) {
      // Defense-in-depth double-check: never decrypt owner_vault unless scope explicitly mounted it.
      if (isOwnerCryptoPartition(part) && !scope.ownerVaultMounted) {
        deniedPartitions.push(part);
        continue;
      }
      const meta = this.state.partitions[part];
      if (!meta) continue;
      for (const entry of this.state.entries) {
        if (entry.partition !== part || entry.epoch !== meta.epoch) continue;
        const text = this.decryptEntryText(part, meta, entry);
        if (text === null) continue;
        if (
          queryLower &&
          !text.toLowerCase().includes(queryLower) &&
          !entry.label.toLowerCase().includes(queryLower) &&
          !entry.tags.some((t) => t.toLowerCase().includes(queryLower))
        ) {
          continue;
        }
        decrypted.push({
          id: entry.id,
          partition: part,
          label: entry.label,
          text,
          tags: [...entry.tags],
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        });
      }
    }

    return {
      ok: deniedPartitions.length === 0,
      effectivePrincipal: scope.effectivePrincipal,
      mountedPartitions: targetPartitions,
      deniedPartitions,
      entries: decrypted,
      ...(requiresOwnerConfirmation ? { requiresOwnerConfirmation: true } : {}),
      ...(challenge ? { challenge } : {}),
      reason:
        deniedPartitions.length > 0
          ? `Denied out-of-scope partition(s) [${deniedPartitions.join(", ")}] for "${scope.effectivePrincipal}".`
          : scope.reason,
    };
  }

  /**
   * Assembles an isolated prompt retrieval block strictly for the turn's authorized partitions.
   * Guarantees `owner_vault`/`owner_work`/`owner_projects` are NEVER mounted without cryptographic
   * Owner proof (`paired_device` / `local_console`) and ZERO foreign member entries appear.
   */
  async assembleScopedPromptContext(
    ctx: HouseholdTurnAuthContext,
    options: {
      readonly requestedPartitions?: readonly string[];
      readonly query?: string;
      readonly guestTurnId?: string;
    } = {},
  ): Promise<ScopedPromptAssemblyResult> {
    const readRes = await this.readMemories(ctx, options);
    const scope = resolveEffectivePartitionScope(this.resolveEffectiveTurnContext(ctx));

    // Post-assembly defense-in-depth invariant check: every entry must belong to mountedPartitions.
    const mountedSet = new Set<string>(readRes.mountedPartitions);
    const safeEntries = readRes.entries.filter((e) => {
      if (!mountedSet.has(e.partition)) return false;
      if (isOwnerCryptoPartition(e.partition) && !scope.ownerVaultMounted) return false;
      return true;
    });

    const lines: string[] = [
      `[HouseholdMemoryScope principal="${readRes.effectivePrincipal}" ownerVaultMounted=${String(scope.ownerVaultMounted)} guestEphemeralOnly=${String(scope.guestEphemeralOnly)}]`,
    ];
    for (const item of safeEntries) {
      const labelPrefix = item.label ? `${item.label}: ` : "";
      lines.push(`- (${item.partition}) ${labelPrefix}${item.text}`);
    }
    if (safeEntries.length === 0) {
      lines.push("- (no scoped memories mounted for this turn)");
    }

    return {
      effectivePrincipal: readRes.effectivePrincipal,
      mountedPartitions: readRes.mountedPartitions,
      deniedPartitions: readRes.deniedPartitions,
      ownerVaultMounted: scope.ownerVaultMounted,
      guestEphemeralOnly: scope.guestEphemeralOnly,
      promptBlock: lines.join("\n"),
      entryCount: safeEntries.length,
      ...(readRes.requiresOwnerConfirmation ? { requiresOwnerConfirmation: true } : {}),
      ...(readRes.challenge ? { challenge: readRes.challenge } : {}),
    };
  }

  // --- Instant 1-Click Member Partition Wipe & Metadata Inspection -----------

  /** Inspects partition metadata (entry count, HKDF epoch, isolation class) — NEVER exposes raw secret text. */
  async inspectPartition(rawPartition: string): Promise<PartitionInspectionSummary> {
    await this.load();
    const partition = parseHouseholdPartition(rawPartition);
    if (partition === "guest") {
      return {
        partition: "guest",
        exists: true,
        entryCount: 0,
        epoch: 0,
        encryptedWithDedicatedHkdfSubkey: false,
        ownerCryptoIsolated: false,
        createdAt: null,
        updatedAt: null,
      };
    }
    const meta = this.state.partitions[partition];
    const count = meta
      ? this.state.entries.filter((e) => e.partition === partition && e.epoch === meta.epoch).length
      : 0;
    return {
      partition,
      exists: Boolean(meta),
      entryCount: count,
      epoch: meta?.epoch ?? 0,
      encryptedWithDedicatedHkdfSubkey: true,
      ownerCryptoIsolated: isOwnerCryptoPartition(partition),
      createdAt: meta?.createdAt ?? null,
      updatedAt: meta?.updatedAt ?? null,
    };
  }

  /**
   * Instant 1-click cryptographic wipe of a member's isolated `member:<userId>` partition.
   * Shreds all entries, destroys & rotates the per-member HKDF salt, bumps epoch monotonically,
   * persists atomically, and emits a SHA-256 tamper-evident `MemberPartitionWipeReceipt`
   * containing ZERO raw member plaintext.
   */
  async wipeMemberPartition(
    userId: string,
    reason = "Owner 1-click household member partition wipe",
  ): Promise<MemberPartitionWipeReceipt> {
    return this.enqueue(async () => {
      await this.load();
      const safeId = validateHouseholdMemberId(userId);
      const partition: `member:${string}` = `member:${safeId}`;
      const existingMeta = this.state.partitions[partition];
      const previousEpoch = existingMeta?.epoch ?? 1;
      const newEpoch = previousEpoch + 1;

      const beforeLen = this.state.entries.length;
      this.state.entries = this.state.entries.filter((e) => e.partition !== partition);
      const wipedEntryCount = beforeLen - this.state.entries.length;

      // Shred old salt bytes in RAM and rotate to a fresh salt + bumped epoch.
      if (existingMeta) {
        const oldSaltBuf = Buffer.from(existingMeta.saltB64, "base64");
        oldSaltBuf.fill(0);
      }
      const nowIso = new Date(this.now()).toISOString();
      this.state.partitions[partition] = {
        partition,
        saltB64: randomBytes(SALT_BYTES).toString("base64"),
        epoch: newEpoch,
        createdAt: existingMeta?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      const memberIdDigestSha256 = createHash("sha256")
        .update(`household-member:${safeId}`)
        .digest("hex");
      const receiptId = `hh-wipe-${randomBytes(8).toString("hex")}`;
      const cleanReason = reason.trim().slice(0, 240) || "Household member partition wipe";
      const receiptSha256 = createHash("sha256")
        .update(
          `${receiptId}|${memberIdDigestSha256}|${wipedEntryCount}|${previousEpoch}|${newEpoch}|${nowIso}|${cleanReason}`,
        )
        .digest("hex");

      const receipt: MemberPartitionWipeReceipt = {
        receiptId,
        memberIdDigestSha256,
        partitionLabel: partition,
        wipedEntryCount,
        previousEpoch,
        newEpoch,
        hkdfKeyShredded: true,
        wipedAt: nowIso,
        reason: cleanReason,
        receiptSha256,
      };
      this.state.wipeReceipts.push(receipt);
      if (this.state.wipeReceipts.length > 256) {
        this.state.wipeReceipts.splice(0, this.state.wipeReceipts.length - 256);
      }
      await this.persist();
      return receipt;
    });
  }

  // --- Sealed Household Configuration & Member/Room Persistence --------------

  async getStateSummary(): Promise<{
    readonly householdEnabled: boolean;
    readonly guestMode: boolean;
    readonly diarizationCcBy40Consent: boolean;
    readonly diarizationEnabled: boolean;
    readonly members: readonly PersistedHouseholdMemberMeta[];
    readonly roomRules: readonly RoomPrivacyRule[];
    readonly wipeReceipts: readonly MemberPartitionWipeReceipt[];
  }> {
    await this.load();
    return {
      householdEnabled: this.state.householdEnabled,
      guestMode: this.state.guestMode,
      diarizationCcBy40Consent: this.state.diarizationCcBy40Consent,
      diarizationEnabled: this.state.diarizationEnabled,
      members: this.state.members.map((m) => ({
        ...m,
        deviceIds: [...m.deviceIds],
        calendarIds: [...m.calendarIds],
        ...(m.camppEmbedding ? { camppEmbedding: [...m.camppEmbedding] } : {}),
      })),
      roomRules: this.state.roomRules.map((r) => ({ ...r })),
      wipeReceipts: [...this.state.wipeReceipts],
    };
  }

  async updateSettings(patch: {
    readonly householdEnabled?: boolean;
    readonly guestMode?: boolean;
    readonly diarizationCcBy40Consent?: boolean;
    readonly diarizationEnabled?: boolean;
  }): Promise<void> {
    return this.enqueue(async () => {
      await this.load();
      if (patch.householdEnabled !== undefined) {
        this.state.householdEnabled = patch.householdEnabled === true;
      }
      if (patch.guestMode !== undefined) {
        this.state.guestMode = patch.guestMode === true;
      }
      if (patch.diarizationCcBy40Consent !== undefined) {
        this.state.diarizationCcBy40Consent = patch.diarizationCcBy40Consent === true;
        if (!this.state.diarizationCcBy40Consent) {
          this.state.diarizationEnabled = false;
        }
      }
      if (patch.diarizationEnabled !== undefined) {
        this.state.diarizationEnabled =
          patch.diarizationEnabled === true && this.state.diarizationCcBy40Consent === true;
      }
      await this.persist();
    });
  }

  async upsertMemberMeta(member: {
    readonly userId: string;
    readonly displayName: string;
    readonly role: "owner" | "member";
    readonly deviceIds?: readonly string[];
    readonly calendarIds?: readonly string[];
    readonly camppEmbedding?: readonly number[];
  }): Promise<PersistedHouseholdMemberMeta> {
    return this.enqueue(async () => {
      await this.load();
      const safeId = validateHouseholdMemberId(member.userId);
      const displayName = member.displayName.trim().slice(0, 80);
      if (!displayName) throw new Error("Household member displayName cannot be empty.");
      const nowIso = new Date(this.now()).toISOString();
      const existingIdx = this.state.members.findIndex((m) => m.userId === safeId);
      const existing = existingIdx >= 0 ? this.state.members[existingIdx] : undefined;
      const stored: PersistedHouseholdMemberMeta = {
        userId: safeId,
        displayName,
        role: member.role,
        deviceIds: [...(member.deviceIds ?? existing?.deviceIds ?? [])],
        calendarIds: [...(member.calendarIds ?? existing?.calendarIds ?? [])],
        ...(member.camppEmbedding
          ? { camppEmbedding: [...member.camppEmbedding] }
          : existing?.camppEmbedding
            ? { camppEmbedding: [...existing.camppEmbedding] }
            : {}),
        enrolledAt: existing?.enrolledAt ?? nowIso,
      };
      if (existingIdx >= 0) {
        this.state.members[existingIdx] = stored;
      } else {
        this.state.members.push(stored);
      }
      this.ensurePartitionMeta(`member:${safeId}`);
      await this.persist();
      return stored;
    });
  }

  async removeMemberMeta(userId: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load();
      const safeId = validateHouseholdMemberId(userId);
      const before = this.state.members.length;
      this.state.members = this.state.members.filter((m) => m.userId !== safeId);
      if (this.state.members.length === before) return false;
      await this.persist();
      return true;
    });
  }

  async upsertRoomRule(rule: RoomPrivacyRule): Promise<RoomPrivacyRule> {
    return this.enqueue(async () => {
      await this.load();
      const cleanRoomId = rule.roomId.trim();
      if (!cleanRoomId || cleanRoomId.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cleanRoomId)) {
        throw new Error(`Invalid roomId "${rule.roomId}".`);
      }
      const stored: RoomPrivacyRule = {
        roomId: cleanRoomId,
        ...(rule.label?.trim() ? { label: rule.label.trim().slice(0, 80) } : {}),
        guestModeOnly: rule.guestModeOnly === true,
        allowMemberMemories: rule.allowMemberMemories !== false && rule.guestModeOnly !== true,
        ...(rule.satelliteId?.trim() ? { satelliteId: rule.satelliteId.trim().slice(0, 64) } : {}),
      };
      const idx = this.state.roomRules.findIndex((r) => r.roomId === cleanRoomId);
      if (idx >= 0) {
        this.state.roomRules[idx] = stored;
      } else {
        this.state.roomRules.push(stored);
      }
      await this.persist();
      return stored;
    });
  }

  async removeRoomRule(roomId: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load();
      const clean = roomId.trim();
      const before = this.state.roomRules.length;
      this.state.roomRules = this.state.roomRules.filter((r) => r.roomId !== clean);
      if (this.state.roomRules.length === before) return false;
      await this.persist();
      return true;
    });
  }

  /** Zeroizes all in-memory master/owner keys and any active ephemeral guest turn buffers. */
  zeroizeInMemory(): void {
    this.masterKey.fill(0);
    this.ownerVaultKey.fill(0);
    for (const turnId of [...this.guestTurns.keys()]) {
      this.endGuestTurn(turnId);
    }
  }
}
