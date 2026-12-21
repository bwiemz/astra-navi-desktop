import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  VHarnessCancelRejectionView,
  VHarnessCTraceConsent,
  VHarnessCTraceErasure,
  VHarnessCTracePurpose,
  VHarnessCTraceTagView,
  VHarnessStorageView,
  VHarnessTicketAuditEntryView,
} from "../shared/v90VharnessIpc.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollowSync } from "./noFollowOpen.ts";
import {
  canonicalNameSync,
  isNetworkPath,
  leadsToAnotherMachineSync,
  NODE_PATH_HOST,
  type PathHost,
} from "./pathIdentity.ts";

/**
 * Roadmap v9 Phase `v9.0` Track 1 — Lean 4 `TAP` Proof-Carrying Action Tickets,
 * Immutable-Spec Hard Block, `C-Trace` Policy Tags & Encrypted Audit Store
 * (`src/core/tapProofTickets.ts`).
 *
 * Security Invariants:
 * 1. **Immutable-Spec Rule (`arXiv:2509.22908` / DGM Node-114):** Canonical Lean 4 spec
 *    `formal/lean/TapActionGuard.lean` is strictly human-audited and pinned by
 *    `IMMUTABLE_TAP_SPEC_SHA256`. LLM tools are hard-blocked from mutating `formal/lean/`.
 * 2. **Byte-Identical Cryptographic Binding:** `computeTapTicketSigningPayload` matches
 *    `canonical_tap_ticket_payload` in `hands/astra-vharness-kernel/src/crypto.rs` 1:1.
 * 3. **Encrypted Zero-Cold-Boot Audit Store:** `vharness-audit.enc` writes `0` files on
 *    cold boot when unused, `0` plaintext bytes, and survives daemon restart.
 */

export const IMMUTABLE_TAP_SPEC_REL_PATH = "formal/lean/TapActionGuard.lean" as const;
export const IMMUTABLE_TAP_SPEC_SHA256 =
  "44e36055a0a6b31294c22ea96025fcde260713ee64cda27ab722fa7feb62964f" as const;
export const VHARNESS_AUDIT_SEALED_FILE = "vharness-audit.enc" as const;
export const MAX_TAP_TICKET_TTL_MS = 300_000 as const;
export const DEFAULT_TAP_TICKET_TTL_MS = 30_000 as const;
export const IMMUTABLE_SPEC_BLOCK_REASON =
  "Blocked by Immutable-Spec Rule (v9.0 TAP): formal/lean/ safety specifications are read-only to LLM tools." as const;

export type TapActionTier = 0 | 1 | 2 | 3;

export interface TapProofTicket {
  readonly ticketId: string;
  readonly epoch: number;
  readonly turnId: number;
  readonly tier: TapActionTier;
  readonly toolName: string;
  readonly targetPath: string;
  readonly actionDigest: string;
  readonly ownerApproved: boolean;
  readonly ctrace: VHarnessCTraceTagView;
  readonly specSha256: string;
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly signatureHex: string;
}

export interface IssueTapTicketRequest {
  readonly epoch: number;
  readonly turnId: number;
  readonly tier: TapActionTier;
  readonly toolName: string;
  readonly targetPath: string;
  readonly actionInput?: unknown;
  readonly ownerApproved: boolean;
  readonly ctrace: VHarnessCTraceTagView;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly specSha256Override?: string;
  readonly nonceOverride?: string;
}

export interface ImmutableSpecCheckResult {
  readonly ok: boolean;
  readonly relPath: string;
  readonly expectedSha256: string;
  readonly actualSha256: string | null;
  readonly reason: string;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function constantTimeHexEq(a: string, b: string): boolean {
  const aa = Buffer.from(a.trim().toLowerCase(), "utf8");
  const bb = Buffer.from(b.trim().toLowerCase(), "utf8");
  if (aa.length !== bb.length || aa.length === 0) return false;
  return timingSafeEqual(aa, bb);
}

function hasFormalLeanSegments(candidate: string): boolean {
  const parts = candidate.split(/[\\/]/);
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      stack.pop();
      continue;
    }
    stack.push(part.toLowerCase());
  }
  for (let i = 0; i + 1 < stack.length; i += 1) {
    if (stack[i] === "formal" && stack[i + 1] === "lean") {
      return true;
    }
  }
  return false;
}

function isContainedInsideDir(dirPath: string, targetPath: string): boolean {
  const normDir = dirPath.replace(/\\/g, "/");
  const normTarget = targetPath.replace(/\\/g, "/");
  const cmpDir = process.platform === "win32" ? normDir.toLowerCase() : normDir;
  const cmpTarget = process.platform === "win32" ? normTarget.toLowerCase() : normTarget;
  const rel = relative(cmpDir, cmpTarget);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    return false;
  }
  return true;
}

function isUncOrRemotePathSpelling(raw: string): boolean {
  if (isNetworkPath(raw)) return true;
  const s = raw.trimStart();
  return /^\\\\/.test(s) || /^\\\?\?\\/.test(s) || /^\/\?\?\//.test(s);
}

/**
 * Resolves symlink chains (file symlinks, directory symlinks, multi-hop chains, and dangling
 * symlinks) while NEVER touching Windows UNC/network shares and reusing `pathIdentity.ts`'s
 * per-verdict `withLinkMemo` cache so lookup cost remains strictly bounded.
 *
 * Always normalizes separators to forward slashes before invoking `canonicalNameSync`
 * (required on Windows so `followLinksSync` walks every directory/junction segment even when
 * the leaf file does not yet exist).
 */
export function resolveCanonicalPathWithTail(
  absTarget: string,
  host: PathHost = NODE_PATH_HOST,
): string {
  if (isUncOrRemotePathSpelling(absTarget) || leadsToAnotherMachineSync(absTarget, host)) {
    return absTarget;
  }
  const normalized = host === NODE_PATH_HOST ? resolve(absTarget) : absTarget;
  if (isUncOrRemotePathSpelling(normalized) || leadsToAnotherMachineSync(normalized, host)) {
    return normalized;
  }
  return canonicalNameSync(normalized.replace(/\\/g, "/"), host);
}

function resolveLeanDirContext(baseDir?: string): {
  readonly baseDir: string;
  readonly lexicalLeanDir: string;
  readonly canonicalLeanDir: string;
} | null {
  if (!baseDir || !baseDir.trim()) return null;
  if (isUncOrRemotePathSpelling(baseDir) || leadsToAnotherMachineSync(baseDir)) {
    return null;
  }
  const cleanBase = resolve(baseDir);
  const lexicalLeanDir = resolve(cleanBase, "formal", "lean");
  let canonicalLeanDir: string;
  try {
    canonicalLeanDir = resolveCanonicalPathWithTail(lexicalLeanDir);
  } catch {
    canonicalLeanDir = lexicalLeanDir;
  }
  return { baseDir: cleanBase, lexicalLeanDir, canonicalLeanDir };
}

function checkImmutablePathWithContext(
  rawPath: string,
  ctx: {
    readonly baseDir: string;
    readonly lexicalLeanDir: string;
    readonly canonicalLeanDir: string;
  } | null,
): boolean {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;

  if (hasFormalLeanSegments(trimmed)) return true;
  if (isUncOrRemotePathSpelling(trimmed)) return false;
  if (trimmed.startsWith("~") || trimmed.startsWith("-")) return false;

  let absTarget: string | null = null;
  if (isAbsolute(trimmed)) {
    absTarget = resolve(trimmed);
  } else if (ctx) {
    absTarget = resolve(ctx.baseDir, trimmed);
  }
  if (!absTarget) return false;
  if (isUncOrRemotePathSpelling(absTarget) || leadsToAnotherMachineSync(absTarget)) {
    return false;
  }

  try {
    const canonicalTarget = resolveCanonicalPathWithTail(absTarget);
    if (hasFormalLeanSegments(canonicalTarget)) {
      return true;
    }
    if (ctx) {
      if (
        isContainedInsideDir(ctx.canonicalLeanDir, canonicalTarget) ||
        isContainedInsideDir(ctx.lexicalLeanDir, absTarget) ||
        isContainedInsideDir(ctx.lexicalLeanDir, canonicalTarget)
      ) {
        return true;
      }
    }
  } catch {
    // Ignore unexpected fs errors; lexical checks already ran.
  }
  return false;
}

/**
 * Normalizes separators, `..` segments, and symlink chains (`canonicalNameSync` + `withLinkMemo`
 * with zero UNC/network share touches) and returns true iff the path touches `formal/lean`
 * (case-insensitive, cross-OS `/` and `\`, matching `is_immutable_lean_spec_path_bytes`).
 */
export function isImmutableFormalSpecPath(rawPath: string, baseDir?: string): boolean {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (hasFormalLeanSegments(trimmed)) return true;
  if (isUncOrRemotePathSpelling(trimmed)) return false;
  const ctx = resolveLeanDirContext(baseDir);
  return checkImmutablePathWithContext(trimmed, ctx);
}

/**
 * Checks whether a shell command string references `formal/lean` (lexically or via symlinks in `baseDir`),
 * strictly avoiding UNC/network path lookups and resolving `baseDir` once per command.
 */
export function commandTargetsImmutableFormalSpec(command: string, baseDir?: string): boolean {
  if (typeof command !== "string" || !command.trim()) return false;
  // Normalize backslashes and inspect whitespace/quote-delimited tokens + inline redirections.
  const normalized = command.replace(/\\/g, "/");
  if (/(?:^|[\s"'`=:(;>|&])(?:\.\/|\.\.\/|\/[^\s"'`]*)?formal\/lean(?:$|[\s"'`/;>|&)])/i.test(normalized)) {
    return true;
  }
  // Resolve baseDir context once per command (returns null immediately for UNC/network workspaces).
  const ctx = resolveLeanDirContext(baseDir);
  const tokens = normalized.split(/[\s"'`;|&<>()]+/);
  for (const tok of tokens) {
    if (!tok) continue;
    if (checkImmutablePathWithContext(tok, ctx)) return true;
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0 && eqIdx + 1 < tok.length) {
      const rhs = tok.slice(eqIdx + 1);
      if (checkImmutablePathWithContext(rhs, ctx)) return true;
    }
  }
  return false;
}

/**
 * Reads `formal/lean/TapActionGuard.lean` with `openNoFollowSync` (rejecting symlinks) and
 * verifies its SHA-256 against `IMMUTABLE_TAP_SPEC_SHA256`.
 */
export function verifyImmutableTapSpecOnDisk(repoRoot?: string): ImmutableSpecCheckResult {
  const root =
    repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const absPath = join(root, IMMUTABLE_TAP_SPEC_REL_PATH);
  if (!existsSync(absPath)) {
    return {
      ok: false,
      relPath: IMMUTABLE_TAP_SPEC_REL_PATH,
      expectedSha256: IMMUTABLE_TAP_SPEC_SHA256,
      actualSha256: null,
      reason: `Missing immutable Lean 4 spec: ${IMMUTABLE_TAP_SPEC_REL_PATH}`,
    };
  }
  try {
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        relPath: IMMUTABLE_TAP_SPEC_REL_PATH,
        expectedSha256: IMMUTABLE_TAP_SPEC_SHA256,
        actualSha256: null,
        reason: "Refused symlink or non-regular file at formal/lean/TapActionGuard.lean",
      };
    }
    const fd = openNoFollowSync(absPath, fsConstants.O_RDONLY);
    let raw: Buffer;
    try {
      raw = readFileSync(fd);
    } finally {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    const actualSha256 = sha256Hex(raw);
    const matched = constantTimeHexEq(actualSha256, IMMUTABLE_TAP_SPEC_SHA256);
    return {
      ok: matched,
      relPath: IMMUTABLE_TAP_SPEC_REL_PATH,
      expectedSha256: IMMUTABLE_TAP_SPEC_SHA256,
      actualSha256,
      reason: matched
        ? "On-disk formal/lean/TapActionGuard.lean matches pinned IMMUTABLE_TAP_SPEC_SHA256."
        : `SHA-256 mismatch on ${IMMUTABLE_TAP_SPEC_REL_PATH} (disk=${actualSha256.slice(0, 12)} vs pinned=${IMMUTABLE_TAP_SPEC_SHA256.slice(0, 12)}).`,
    };
  } catch (err) {
    return {
      ok: false,
      relPath: IMMUTABLE_TAP_SPEC_REL_PATH,
      expectedSha256: IMMUTABLE_TAP_SPEC_SHA256,
      actualSha256: null,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

const TIER3_IRREVERSIBLE_PREVIEW_TYPES = new Set([
  "shell_destructive",
  "outbound_send",
  "payment",
  "delete",
  "public_post",
  "remote_action",
]);

const TIER3_SHELL_RE =
  /(?:^|[;&|(\n]\s*)(?:rm|rmdir|shred|dd|mkfs(?:\.[a-z0-9]+)?|truncate|killall|pkill|format|diskpart|reboot|shutdown|poweroff)\b|\bgit\s+(?:push\s+(?:--force|-f\b|--force-with-lease)|reset\s+--hard|clean\s+-[a-z]*f)|\bsystemctl\s+(?:stop|disable|mask)\b|\b(?:npm|cargo|gh)\s+(?:publish|release\s+create)\b|\b(?:DROP\s+(?:TABLE|DATABASE)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i;

const TIER3_EXTERNAL_TOOL_RE =
  /(?:^|[_:.-])(pay|payment|transfer|wire|publish|deploy|release|delete|erase|wipe|purge|destroy|send_email|send_mail|send_message|broadcast|submit_order|submit_form)(?:$|[_:.-])/i;

/**
 * Classifies a tool invocation into ActionTier 0..3.
 * Tier 3 encompasses every irreversible OS, external, publish, payment, remote-mutation,
 * or destructive shell action requiring a verified `TAP` proof ticket.
 */
export function classifyToolActionTier(
  toolName: string,
  input: unknown,
  actionPreview?: { irreversible?: boolean; actionType?: string } | null,
): TapActionTier {
  if (actionPreview?.irreversible === true) return 3;
  if (actionPreview?.actionType && TIER3_IRREVERSIBLE_PREVIEW_TYPES.has(actionPreview.actionType)) {
    return 3;
  }
  if (toolName === "remote") {
    const action =
      typeof input === "object" && input !== null
        ? String((input as Record<string, unknown>)["action"] ?? "")
        : "";
    if (action && action !== "read" && action !== "list" && action !== "backups") {
      return 3;
    }
  }
  if (toolName === "run_command" || toolName === "start_mission") {
    const cmd =
      typeof input === "object" && input !== null
        ? String((input as Record<string, unknown>)["command"] ?? "")
        : "";
    if (TIER3_SHELL_RE.test(cmd)) return 3;
    return 2;
  }
  if (TIER3_EXTERNAL_TOOL_RE.test(toolName)) return 3;
  if (toolName === "write_file") return 1;
  if (
    toolName === "read_file" ||
    toolName === "find_files" ||
    toolName === "web_search" ||
    toolName === "recall" ||
    toolName === "calculate" ||
    toolName === "weather" ||
    toolName === "ship_status"
  ) {
    return 0;
  }
  return 2;
}

/**
 * Canonical domain-separated signing message matching `canonical_tap_ticket_payload` in
 * `hands/astra-vharness-kernel/src/crypto.rs` byte-for-byte.
 */
export function computeTapTicketSigningPayload(
  ticket: Omit<TapProofTicket, "signatureHex">,
): string {
  return [
    "ASTRA-TAP-V1",
    ticket.ticketId,
    String(ticket.epoch),
    String(ticket.turnId),
    String(ticket.tier),
    ticket.toolName,
    ticket.targetPath,
    ticket.actionDigest,
    ticket.ownerApproved ? "1" : "0",
    ticket.ctrace.consent,
    ticket.ctrace.purpose,
    ticket.ctrace.erasure,
    ticket.ctrace.tainted ? "1" : "0",
    ticket.specSha256,
    ticket.nonce,
    String(ticket.issuedAtMs),
    String(ticket.expiresAtMs),
  ].join("|");
}

export function signTapTicketPayload(
  ticket: Omit<TapProofTicket, "signatureHex">,
  signingKeyHex: string,
): string {
  const keyBuf = Buffer.from(signingKeyHex, "hex");
  if (keyBuf.length !== 32) {
    throw new Error("TAP signing key must be 32 bytes (64 hex chars).");
  }
  const msg = computeTapTicketSigningPayload(ticket);
  return createHmac("sha256", keyBuf).update(msg, "utf8").digest("hex");
}

/**
 * Issues deterministic HMAC-SHA256-signed proof-carrying `TAP` tickets bound to
 * `(epoch, turnId, tier, actionDigest, C-Trace tags, IMMUTABLE_TAP_SPEC_SHA256, CSPRNG nonce)`.
 */
export class TapProofTicketIssuer {
  private readonly signingKeyHex: string;
  private readonly now: () => number;

  constructor(options: { signingKeyHex?: string; now?: () => number } = {}) {
    this.signingKeyHex = options.signingKeyHex ?? randomBytes(32).toString("hex");
    if (!/^[0-9a-f]{64}$/i.test(this.signingKeyHex)) {
      throw new Error("TapProofTicketIssuer signingKeyHex must be 64 hex chars.");
    }
    this.now = options.now ?? Date.now;
  }

  getSigningKeyHex(): string {
    return this.signingKeyHex;
  }

  issue(req: IssueTapTicketRequest): TapProofTicket {
    const issuedAtMs = Math.max(0, Math.trunc(req.nowMs ?? this.now()));
    const rawTtl = req.ttlMs ?? DEFAULT_TAP_TICKET_TTL_MS;
    const ttlMs = Math.max(0, Math.trunc(rawTtl));
    const expiresAtMs = issuedAtMs + ttlMs;
    const ticketId = `tap-${randomUUID().slice(0, 12)}`;
    const nonce = req.nonceOverride ?? randomBytes(16).toString("hex");
    const actionDigest = sha256Hex(
      JSON.stringify({
        toolName: req.toolName,
        targetPath: req.targetPath,
        actionInput: req.actionInput ?? null,
      }),
    ).slice(0, 32);
    const unsigned: Omit<TapProofTicket, "signatureHex"> = {
      ticketId,
      epoch: Math.max(0, Math.trunc(req.epoch)),
      turnId: Math.max(0, Math.trunc(req.turnId)),
      tier: req.tier,
      toolName: req.toolName.slice(0, 128),
      targetPath: req.targetPath.slice(0, 512),
      actionDigest,
      ownerApproved: req.ownerApproved === true,
      ctrace: {
        consent: req.ctrace.consent,
        purpose: req.ctrace.purpose,
        erasure: req.ctrace.erasure,
        tainted: req.ctrace.tainted === true,
      },
      specSha256: req.specSha256Override ?? IMMUTABLE_TAP_SPEC_SHA256,
      nonce,
      issuedAtMs,
      expiresAtMs,
    };
    const signatureHex = signTapTicketPayload(unsigned, this.signingKeyHex);
    return { ...unsigned, signatureHex };
  }
}

export function buildDefaultCTraceTag(input: {
  consent?: VHarnessCTraceConsent;
  purpose?: VHarnessCTracePurpose;
  erasure?: VHarnessCTraceErasure;
  tainted?: boolean;
  ownerApproved?: boolean;
}): VHarnessCTraceTagView {
  return {
    consent: input.consent ?? (input.ownerApproved ? "granted" : "missing"),
    purpose: input.purpose ?? "owner_direct_task",
    erasure: input.erasure ?? "none",
    tainted: input.tainted === true,
  };
}

interface PersistedVHarnessAuditDoc {
  readonly schemaVersion: 1;
  readonly pinnedSpecSha256: string;
  readonly updatedAtMs: number;
  readonly recentTickets: VHarnessTicketAuditEntryView[];
  readonly recentCancelRejections: VHarnessCancelRejectionView[];
}

const MAX_PERSISTED_TICKETS = 120;
const MAX_PERSISTED_CANCEL_REJECTIONS = 60;

/**
 * Encrypted audit log (`vharness-audit.enc`) for `TAP` proof ticket decisions and
 * cancel-race rejections.
 *
 * Guarantees:
 * - Zero cold-boot writes when unused (only writes after a real verification/rejection).
 * - Zero plaintext bytes on disk (sealed atomically via `EncryptedStore`).
 * - Survives daemon restart cleanly and releases cached memory on vault lock.
 */
export class VHarnessAuditStore {
  readonly sealedFilePath: string;
  private enc: EncryptedStore | null;
  private loaded = false;
  private tickets: VHarnessTicketAuditEntryView[] = [];
  private cancelRejections: VHarnessCancelRejectionView[] = [];
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: { dataDir: string; encryptedStore?: EncryptedStore | null }) {
    this.sealedFilePath = join(options.dataDir, VHARNESS_AUDIT_SEALED_FILE);
    this.enc = options.encryptedStore ?? null;
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      this.releaseLockedCaches();
    }
  }

  releaseLockedCaches(): void {
    this.loaded = false;
    this.tickets = [];
    this.cancelRejections = [];
  }

  async loadIfExists(): Promise<void> {
    if (this.loaded) return;
    if (!this.enc || !existsSync(this.sealedFilePath)) {
      this.loaded = true;
      return;
    }
    let plain: Buffer | null = null;
    try {
      plain = await this.enc.readEncrypted(VHARNESS_AUDIT_SEALED_FILE);
      const parsed = JSON.parse(plain.toString("utf8")) as Partial<PersistedVHarnessAuditDoc>;
      if (Array.isArray(parsed.recentTickets)) {
        this.tickets = parsed.recentTickets.slice(-MAX_PERSISTED_TICKETS);
      }
      if (Array.isArray(parsed.recentCancelRejections)) {
        this.cancelRejections = parsed.recentCancelRejections.slice(-MAX_PERSISTED_CANCEL_REJECTIONS);
      }
      this.loaded = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.loaded = true;
        return;
      }
      throw new Error(
        `Refused ${VHARNESS_AUDIT_SEALED_FILE}: authenticated decryption failed (tampered or wrong key).`,
        { cause: err },
      );
    } finally {
      plain?.fill(0);
    }
  }

  async recordTicketAudit(entry: VHarnessTicketAuditEntryView): Promise<void> {
    await this.loadIfExists();
    this.tickets.push(entry);
    if (this.tickets.length > MAX_PERSISTED_TICKETS) {
      this.tickets = this.tickets.slice(-MAX_PERSISTED_TICKETS);
    }
    await this.persist();
  }

  async recordCancelRejection(entry: VHarnessCancelRejectionView): Promise<void> {
    await this.loadIfExists();
    this.cancelRejections.push(entry);
    if (this.cancelRejections.length > MAX_PERSISTED_CANCEL_REJECTIONS) {
      this.cancelRejections = this.cancelRejections.slice(-MAX_PERSISTED_CANCEL_REJECTIONS);
    }
    await this.persist();
  }

  getRecentTickets(): readonly VHarnessTicketAuditEntryView[] {
    return [...this.tickets].reverse();
  }

  getRecentCancelRejections(): readonly VHarnessCancelRejectionView[] {
    return [...this.cancelRejections].reverse();
  }

  getStorageStatus(): VHarnessStorageView {
    const persisted = existsSync(this.sealedFilePath);
    const sealedBytes = persisted ? statSync(this.sealedFilePath).size : 0;
    return {
      sealedFile: VHARNESS_AUDIT_SEALED_FILE,
      persisted,
      sealedBytes,
      auditEntryCount: this.tickets.length,
      cancelRejectionCount: this.cancelRejections.length,
    };
  }

  private persist(): Promise<void> {
    if (!this.enc) return Promise.resolve();
    const enc = this.enc;
    const run = async (): Promise<void> => {
      const doc: PersistedVHarnessAuditDoc = {
        schemaVersion: 1,
        pinnedSpecSha256: IMMUTABLE_TAP_SPEC_SHA256,
        updatedAtMs: Date.now(),
        recentTickets: this.tickets,
        recentCancelRejections: this.cancelRejections,
      };
      const buf = Buffer.from(JSON.stringify(doc), "utf8");
      try {
        await enc.writeEncrypted(VHARNESS_AUDIT_SEALED_FILE, buf);
      } finally {
        buf.fill(0);
      }
    };
    const next = this.persistQueue.then(run);
    this.persistQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
