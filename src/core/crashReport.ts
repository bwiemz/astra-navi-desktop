import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { homedir, hostname, userInfo } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { CrashpadSummary } from "./crashSummary.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { compileErasureTokenMatcher } from "./memory/policy.ts";
import { SealedDocument } from "./sealedFile.ts";
import { PRIVATE_KEY_HEADER_TEST_RE, withoutSecrets } from "./secrets.ts";
import { redactSupportText, scrubCredentialTokens } from "./supportBundle.ts";

/**
 * Opt-In Previewed PII-Scrubbed Crash Reports & Session Health Ledger (`Phase v5.0`).
 *
 * Privacy & Security Invariants:
 * 1. Strictly OPT-IN (`crashReportsEnabled: false` by default — zero background network!).
 * 2. Local encrypted session health & sanitized crash ledger stored strictly sealed in
 *    `crash-health.enc` (zero plaintext files in `dataDir`), computing exact
 *    `crashFreeSessionRate` against the `>= 98%` beta gate.
 * 3. Aggressive PII & secret scrubbing via `withoutSecrets` + `supportBundle.ts` redaction
 *    rules plus explicit stripping of `/home/<user>/`, `/Users/<user>/`, `C:\Users\<user>\`,
 *    LAN/Tailscale/non-loopback IPs, email addresses, bearer/API tokens, PEM blocks,
 *    hostnames, and local OS usernames.
 * 4. Mandatory preview-before-send gate: `buildCrashReportPreview()` produces an exact
 *    serialized JSON preview, independent `piiAudit`, and one-time SHA-256 `approvalDigest`
 *    which MUST match in constant time before any export/upload is permitted.
 */

/** Sealed local crash & session health ledger filename stored inside `dataDir`. */
export const CRASH_HEALTH_SEALED_FILE = "crash-health.enc" as const;

export const BETA_CRASH_FREE_SESSION_GATE = 0.98 as const;
const MAX_STORED_CRASH_RECORDS = 50;
const MAX_BREADCRUMBS = 25;
const MAX_STACK_CHARS = 8_000;

export type GpuVramBucket = "<=8GB" | "12GB" | "16GB" | "24GB" | "32GB+" | "unknown";

export interface CrashBreadcrumb {
  at: string;
  category: string;
  action: string;
  detail?: string;
}

const CrashBreadcrumbSchema = lazySchema(() => z.object({
  at: z.string().min(1).max(64),
  category: z.string().min(1).max(48),
  action: z.string().min(1).max(64),
  detail: z.string().max(240).optional(),
}));

const SanitizedCrashRecordSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  appVersion: z.string().min(1).max(64),
  channel: z.enum(["stable", "beta"]),
  platform: z.string().min(1).max(32),
  arch: z.string().min(1).max(32),
  gpuModel: z.string().min(1).max(128),
  gpuVramBucket: z.enum(["<=8GB", "12GB", "16GB", "24GB", "32GB+", "unknown"]),
  errorName: z.string().min(1).max(96),
  errorMessage: z.string().max(512),
  sanitizedStack: z.string().max(MAX_STACK_CHARS),
  breadcrumbs: z.array(CrashBreadcrumbSchema).max(MAX_BREADCRUMBS),
  exportedAt: z.string().max(64).nullable(),
}));

export type SanitizedCrashRecord = z.infer<typeof SanitizedCrashRecordSchema>;

const StoredCrashpadSummarySchema = lazySchema(() => z.object({
  dumpId: z.string().min(1).max(64),
  crashedModule: z.string().min(1).max(160),
  version: z.string().min(1).max(64),
  exceptionCode: z.string().min(1).max(96),
  topFrames: z.array(z.string().min(1).max(240)).max(16),
  timestampIso: z.string().min(1).max(64),
  scrubbed: z.literal(true),
}));

const CrashHealthStateSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  crashReportsEnabled: z.boolean(),
  totalSessions: z.number().int().min(0),
  cleanSessions: z.number().int().min(0),
  crashedSessions: z.number().int().min(0),
  activeSessionId: z.string().max(64).nullable(),
  activeSessionStartedAt: z.string().max(64).nullable(),
  approvedExportsCount: z.number().int().min(0),
  consumedApprovalDigests: z.array(z.string().regex(/^[0-9a-f]{64}$/i)).max(100),
  crashRecords: z.array(SanitizedCrashRecordSchema).max(MAX_STORED_CRASH_RECORDS),
  crashpadSummaries: z.array(StoredCrashpadSummarySchema).max(MAX_STORED_CRASH_RECORDS).default([]),
  updatedAt: z.string().min(1).max(64),
}));

export type CrashHealthState = z.infer<typeof CrashHealthStateSchema>;

export interface CrashHealthStatus {
  crashReportsEnabled: boolean;
  totalSessions: number;
  cleanSessions: number;
  crashedSessions: number;
  crashFreeSessionRate: number;
  meetsBetaGate: boolean;
  betaGateThreshold: number;
  storedCrashCount: number;
  crashpadSummaryCount?: number;
  approvedExportsCount: number;
  latestCrashId: string | null;
}

export interface CrashPiiAuditResult {
  passed: boolean;
  findings: string[];
}

export interface CrashReportPreview {
  schemaVersion: 1;
  crashId: string;
  generatedAt: string;
  payload: SanitizedCrashRecord;
  serializedJson: string;
  piiAudit: CrashPiiAuditResult;
  approvalDigest: string;
}

export interface ScrubCrashTextOptions {
  extraHostnames?: readonly string[];
  extraUsernames?: readonly string[];
  extraSecrets?: readonly string[];
}

const UNIX_HOME_DIR_PATH_RE = /\/(?:home|Users)\/[^/\r\n"'<>|:;,]+(?=\/)/g;
const UNIX_HOME_BARE_PATH_RE = /\/(?:home|Users)\/[A-Za-z0-9._-]+/g;
const WIN_HOME_DIR_PATH_RE = /[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)[^\\/\r\n"'<>|:;,]+(?=[\\/])/gi;
const WIN_HOME_BARE_PATH_RE = /[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)[A-Za-z0-9._-]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LAN_IPV4_RE =
  /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g;
const GENERAL_IPV4_RE = /\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:\d{1,3}\.){3}\d{1,3}\b/g;
const NON_LOOPBACK_IPV6_RE =
  /\b(?:fe80:[0-9a-f:]+|f[cd][0-9a-f]{2}:[0-9a-f:]+|(?:[0-9a-f]{1,4}:){1,4}:[0-9a-f:]+|(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4})\b/gi;
const LOCAL_HOSTNAME_SUFFIX_RE =
  /\b[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.(?:local|lan|internal|home\.arpa|ts\.net)\b/gi;
const BEARER_OR_JWT_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const RAW_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|ANRK1-[A-Z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultLocalIdentifiers(): { hostnames: string[]; usernames: string[] } {
  const hostnames: string[] = [];
  const usernames: string[] = [];
  try {
    const h = hostname().trim();
    if (h && h.toLowerCase() !== "localhost") hostnames.push(h);
  } catch {
    // ignore
  }
  try {
    const u = userInfo().username.trim();
    if (u && u.length >= 2) usernames.push(u);
  } catch {
    // ignore
  }
  try {
    const hb = basename(homedir()).trim();
    if (hb && hb.length >= 2 && !usernames.includes(hb)) usernames.push(hb);
  } catch {
    // ignore
  }
  return { hostnames, usernames };
}

/** Maps raw VRAM MiB into a coarse non-identifying bucket (`<=8GB` .. `32GB+`). */
export function bucketGpuVramMiB(vramMiB: number | null | undefined): GpuVramBucket {
  if (typeof vramMiB !== "number" || !Number.isFinite(vramMiB) || vramMiB <= 0) {
    return "unknown";
  }
  const gb = vramMiB / 1024;
  if (gb <= 9) return "<=8GB";
  if (gb <= 13) return "12GB";
  if (gb <= 18) return "16GB";
  if (gb <= 26) return "24GB";
  return "32GB+";
}

/**
 * Aggressively scrubs PII and secrets from crash stack traces, error messages, and breadcrumbs.
 * Combines `withoutSecrets`, `supportBundle.ts` redactors, user-path strippers, email/IP/token
 * redactors, and host/username identifier stripping.
 */
export function scrubCrashText(raw: string, options: ScrubCrashTextOptions = {}): string {
  if (!raw) return "";
  const locals = defaultLocalIdentifiers();
  const allHosts = [...new Set([...locals.hostnames, ...(options.extraHostnames ?? [])])]
    .filter((h) => h.trim().length >= 3)
    .sort((a, b) => b.length - a.length);
  const allUsers = [...new Set([...locals.usernames, ...(options.extraUsernames ?? [])])]
    .filter((u) => u.trim().length >= 3)
    .sort((a, b) => b.length - a.length);

  let text = withoutSecrets(raw);
  text = scrubCredentialTokens(text);
  const supportRes = redactSupportText(
    text,
    [...allHosts, ...allUsers],
    [],
    options.extraSecrets ?? [],
  );
  text = supportRes.text;

  text = text.replace(UNIX_HOME_DIR_PATH_RE, "<HOME>");
  text = text.replace(UNIX_HOME_BARE_PATH_RE, "<HOME>");
  text = text.replace(WIN_HOME_DIR_PATH_RE, "<USER_HOME>");
  text = text.replace(WIN_HOME_BARE_PATH_RE, "<USER_HOME>");
  text = text.replace(EMAIL_RE, "<EMAIL>");
  text = text.replace(LAN_IPV4_RE, "<LAN_IP>");
  text = text.replace(GENERAL_IPV4_RE, "<IP>");
  text = text.replace(NON_LOOPBACK_IPV6_RE, "<IP>");
  text = text.replace(LOCAL_HOSTNAME_SUFFIX_RE, "<HOST>");
  text = text.replace(BEARER_OR_JWT_RE, "Bearer [REDACTED]");
  text = text.replace(RAW_TOKEN_RE, "[REDACTED]");

  for (const host of allHosts) {
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(host)}(?![A-Za-z0-9_-])`, "gi"), "<HOST>");
  }
  for (const user of allUsers) {
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(user)}(?![A-Za-z0-9_-])`, "gi"), "<USER>");
  }

  return text;
}

/**
 * Independent PII & secret leak auditor executed on the serialized crash report JSON before
 * preview approval AND again at export/upload time.
 */
export function auditCrashReportPii(
  serializedJson: string,
  forbiddenLiterals: readonly string[] = [],
  options: { includeLocalIdentifiers?: boolean } = {},
): CrashPiiAuditResult {
  const findings: string[] = [];

  if (UNIX_HOME_DIR_PATH_RE.test(serializedJson) || UNIX_HOME_BARE_PATH_RE.test(serializedJson)) {
    findings.push("Detected unredacted Unix/macOS user home path (/home/... or /Users/...).");
  }
  UNIX_HOME_DIR_PATH_RE.lastIndex = 0;
  UNIX_HOME_BARE_PATH_RE.lastIndex = 0;

  if (WIN_HOME_DIR_PATH_RE.test(serializedJson) || WIN_HOME_BARE_PATH_RE.test(serializedJson)) {
    findings.push("Detected unredacted Windows user profile path (Users\\...).");
  }
  WIN_HOME_DIR_PATH_RE.lastIndex = 0;
  WIN_HOME_BARE_PATH_RE.lastIndex = 0;

  if (EMAIL_RE.test(serializedJson)) {
    findings.push("Detected unredacted email address.");
  }
  EMAIL_RE.lastIndex = 0;

  if (LAN_IPV4_RE.test(serializedJson)) {
    findings.push("Detected unredacted private/LAN/Tailscale IPv4 address.");
  }
  LAN_IPV4_RE.lastIndex = 0;

  if (GENERAL_IPV4_RE.test(serializedJson)) {
    findings.push("Detected unredacted non-loopback IPv4 address.");
  }
  GENERAL_IPV4_RE.lastIndex = 0;

  if (NON_LOOPBACK_IPV6_RE.test(serializedJson)) {
    findings.push("Detected unredacted non-loopback IPv6 address.");
  }
  NON_LOOPBACK_IPV6_RE.lastIndex = 0;

  if (LOCAL_HOSTNAME_SUFFIX_RE.test(serializedJson)) {
    findings.push("Detected unredacted local/LAN/Tailnet hostname.");
  }
  LOCAL_HOSTNAME_SUFFIX_RE.lastIndex = 0;

  if (BEARER_OR_JWT_RE.test(serializedJson) || RAW_TOKEN_RE.test(serializedJson)) {
    findings.push("Detected unredacted credential/API token or JWT.");
  }
  BEARER_OR_JWT_RE.lastIndex = 0;
  RAW_TOKEN_RE.lastIndex = 0;

  if (PRIVATE_KEY_HEADER_TEST_RE.test(serializedJson)) {
    findings.push("Detected unredacted PEM private key header.");
  }

  const lower = serializedJson.toLowerCase();
  for (const literal of forbiddenLiterals) {
    const clean = literal.trim();
    if (clean.length >= 3 && lower.includes(clean.toLowerCase())) {
      findings.push("Detected forbidden sensitive literal in crash report payload.");
      break;
    }
  }

  if (options.includeLocalIdentifiers !== false) {
    const locals = defaultLocalIdentifiers();
    const localIds = [...new Set([...locals.hostnames, ...locals.usernames])].filter(
      (id) => id.trim().length >= 3,
    );
    for (const id of localIds) {
      const tokenRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(id)}(?![A-Za-z0-9_-])`, "i");
      if (tokenRe.test(serializedJson)) {
        findings.push("Detected unredacted local OS username or hostname in crash report payload.");
        break;
      }
    }
  }

  return {
    passed: findings.length === 0,
    findings,
  };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").toLowerCase();
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(ca) || !/^[0-9a-f]{64}$/.test(cb)) return false;
  return timingSafeEqual(Buffer.from(ca, "hex"), Buffer.from(cb, "hex"));
}

/**
 * Builds an audited preview-before-send bundle for a sanitized crash record along with its
 * one-time SHA-256 `approvalDigest` bound to the exact serialized preview bytes.
 */
export function buildCrashReportPreview(
  record: SanitizedCrashRecord,
  options: {
    nowMs?: () => number;
    forbiddenLiterals?: readonly string[];
  } = {},
): CrashReportPreview {
  const validated = SanitizedCrashRecordSchema.parse(record);
  const serializedJson = `${JSON.stringify(validated, null, 2)}\n`;
  const piiAudit = auditCrashReportPii(serializedJson, options.forbiddenLiterals);
  const approvalDigest = sha256Hex(serializedJson);
  return {
    schemaVersion: 1,
    crashId: validated.id,
    generatedAt: new Date((options.nowMs ?? Date.now)()).toISOString(),
    payload: validated,
    serializedJson,
    piiAudit,
    approvalDigest,
  };
}

export interface RecordCrashInput {
  error: Error | { name?: string; message?: string; stack?: string } | string;
  appVersion: string;
  channel: "stable" | "beta";
  platform?: string;
  arch?: string;
  gpuModel?: string | null;
  gpuVramMiB?: number | null;
  breadcrumbs?: readonly CrashBreadcrumb[];
  scrubOptions?: ScrubCrashTextOptions;
}

export type ExportCrashReportResult =
  | { ok: true; crashId: string; approvalDigest: string; bytesSent: number }
  | {
      ok: false;
      code:
        | "OPT_IN_DISABLED"
        | "PII_AUDIT_FAILED"
        | "APPROVAL_DIGEST_MISMATCH"
        | "APPROVAL_REPLAYED"
        | "TRANSPORT_ERROR";
      reason: string;
      findings?: string[];
    };

/**
 * Local encrypted crash & session health ledger (`crash-health.enc`).
 * Defaults strictly to `crashReportsEnabled: false` with zero background network calls.
 */
export class CrashHealthStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;
  private state: CrashHealthState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: { encryptedStore: EncryptedStore; nowMs?: () => number }) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "crash-health.json"),
      this.enc,
      CRASH_HEALTH_SEALED_FILE,
    );
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.opQueue.then(fn);
    this.opQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async flush(): Promise<void> {
    await this.opQueue;
  }

  private defaultState(): CrashHealthState {
    return {
      schemaVersion: 1,
      crashReportsEnabled: false,
      totalSessions: 0,
      cleanSessions: 0,
      crashedSessions: 0,
      activeSessionId: null,
      activeSessionStartedAt: null,
      approvedExportsCount: 0,
      consumedApprovalDigests: [],
      crashRecords: [],
      crashpadSummaries: [],
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private async loadInternal(): Promise<CrashHealthState> {
    if (this.state) return this.cloneState(this.state);
    try {
      const raw = await this.enc.readEncrypted(CRASH_HEALTH_SEALED_FILE);
      const parsed = CrashHealthStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
      if (!parsed.success) {
        throw new Error(`Invalid schema in ${CRASH_HEALTH_SEALED_FILE}: ${parsed.error.message}`);
      }
      this.state = parsed.data;
      return this.cloneState(this.state);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = this.defaultState();
        return this.cloneState(this.state);
      }
      throw new Error(
        `Failed to unseal ${CRASH_HEALTH_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
  }

  load(): Promise<CrashHealthState> {
    return this.runSerialized(() => this.loadInternal());
  }

  private cloneState(state: CrashHealthState): CrashHealthState {
    return {
      ...state,
      consumedApprovalDigests: [...state.consumedApprovalDigests],
      crashRecords: state.crashRecords.map((r) => ({
        ...r,
        breadcrumbs: r.breadcrumbs.map((b) => ({ ...b })),
      })),
      crashpadSummaries: state.crashpadSummaries.map((s) => ({
        ...s,
        topFrames: [...s.topFrames],
      })),
    };
  }

  private async save(state: CrashHealthState): Promise<CrashHealthState> {
    state.updatedAt = new Date(this.nowMs()).toISOString();
    const validated = CrashHealthStateSchema.parse(state);
    await this.doc.write(`${JSON.stringify(validated, null, 2)}\n`);
    this.state = validated;
    return this.cloneState(validated);
  }

  private formatStatus(state: CrashHealthState): CrashHealthStatus {
    const completed = state.cleanSessions + state.crashedSessions;
    const crashFreeSessionRate =
      completed === 0 ? 1 : Number((state.cleanSessions / completed).toFixed(4));
    const latest = state.crashRecords[state.crashRecords.length - 1] ?? null;
    return {
      crashReportsEnabled: state.crashReportsEnabled,
      totalSessions: state.totalSessions,
      cleanSessions: state.cleanSessions,
      crashedSessions: state.crashedSessions,
      crashFreeSessionRate,
      meetsBetaGate: crashFreeSessionRate >= BETA_CRASH_FREE_SESSION_GATE,
      betaGateThreshold: BETA_CRASH_FREE_SESSION_GATE,
      storedCrashCount: state.crashRecords.length,
      crashpadSummaryCount: state.crashpadSummaries.length,
      approvedExportsCount: state.approvedExportsCount,
      latestCrashId: latest?.id ?? null,
    };
  }

  getStatus(): Promise<CrashHealthStatus> {
    return this.runSerialized(async () => this.formatStatus(await this.loadInternal()));
  }

  setCrashReportsEnabled(enabled: boolean): Promise<CrashHealthStatus> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      state.crashReportsEnabled = enabled === true;
      const saved = await this.save(state);
      return this.formatStatus(saved);
    });
  }

  /**
   * Records session start. If a previous session never called `markSessionCleanExit()`,
   * counts that prior session as crashed for accurate local `crashFreeSessionRate`.
   */
  recordSessionStart(): Promise<{ sessionId: string; previousSessionCrashed: boolean }> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      let previousSessionCrashed = false;
      if (state.activeSessionId !== null) {
        state.crashedSessions += 1;
        previousSessionCrashed = true;
      }
      const sessionId = `sess-${randomUUID().slice(0, 12)}`;
      state.totalSessions += 1;
      state.activeSessionId = sessionId;
      state.activeSessionStartedAt = new Date(this.nowMs()).toISOString();
      await this.save(state);
      return { sessionId, previousSessionCrashed };
    });
  }

  /** Marks the active session cleanly exited. */
  markSessionCleanExit(): Promise<CrashHealthStatus> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      if (state.activeSessionId !== null) {
        state.cleanSessions += 1;
        state.activeSessionId = null;
        state.activeSessionStartedAt = null;
        const saved = await this.save(state);
        return this.formatStatus(saved);
      }
      return this.formatStatus(state);
    });
  }

  /** Captures and seals a PII-scrubbed crash record locally (zero network!). */
  recordCrash(input: RecordCrashInput): Promise<SanitizedCrashRecord> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const errObj =
        typeof input.error === "string"
          ? { name: "Error", message: input.error, stack: input.error }
          : input.error;
      const scrubOpts = input.scrubOptions ?? {};

      const breadcrumbs: CrashBreadcrumb[] = (input.breadcrumbs ?? [])
        .slice(-MAX_BREADCRUMBS)
        .map((b) => ({
          at: scrubCrashText(b.at, scrubOpts).slice(0, 64) || new Date(this.nowMs()).toISOString(),
          category: scrubCrashText(b.category, scrubOpts).slice(0, 48) || "runtime",
          action: scrubCrashText(b.action, scrubOpts).slice(0, 64) || "event",
          ...(b.detail ? { detail: scrubCrashText(b.detail, scrubOpts).slice(0, 240) } : {}),
        }));

      const record: SanitizedCrashRecord = {
        schemaVersion: 1,
        id: `crash-${randomUUID().slice(0, 12)}`,
        at: new Date(this.nowMs()).toISOString(),
        appVersion: scrubCrashText(input.appVersion, scrubOpts).slice(0, 64) || "unknown",
        channel: input.channel,
        platform: (input.platform ?? process.platform).slice(0, 32),
        arch: (input.arch ?? process.arch).slice(0, 32),
        gpuModel:
          scrubCrashText(input.gpuModel?.trim() || "unknown", scrubOpts).slice(0, 128) || "unknown",
        gpuVramBucket: bucketGpuVramMiB(input.gpuVramMiB),
        errorName: scrubCrashText(errObj.name?.trim() || "Error", scrubOpts).slice(0, 96) || "Error",
        errorMessage: scrubCrashText(errObj.message?.trim() || "", scrubOpts).slice(0, 512),
        sanitizedStack: scrubCrashText(
          errObj.stack?.trim() || errObj.message?.trim() || "",
          scrubOpts,
        ).slice(0, MAX_STACK_CHARS),
        breadcrumbs,
        exportedAt: null,
      };

      if (state.activeSessionId !== null) {
        state.crashedSessions += 1;
        state.activeSessionId = null;
        state.activeSessionStartedAt = null;
      } else {
        state.totalSessions += 1;
        state.crashedSessions += 1;
      }

      state.crashRecords.push(record);
      if (state.crashRecords.length > MAX_STORED_CRASH_RECORDS) {
        state.crashRecords.splice(0, state.crashRecords.length - MAX_STORED_CRASH_RECORDS);
      }
      await this.save(state);
      return { ...record, breadcrumbs: record.breadcrumbs.map((b) => ({ ...b })) };
    });
  }

  listCrashRecords(): Promise<SanitizedCrashRecord[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return state.crashRecords.map((r) => ({
        ...r,
        breadcrumbs: r.breadcrumbs.map((b) => ({ ...b })),
      }));
    });
  }

  /** Persists zero-PII Crashpad summaries inside sealed `crash-health.enc` (lazy write only when non-empty). */
  recordCrashpadSummaries(summaries: readonly CrashpadSummary[]): Promise<CrashpadSummary[]> {
    if (summaries.length === 0) {
      return this.listCrashpadSummaries();
    }
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const seen = new Set(state.crashpadSummaries.map((s) => s.dumpId));
      let added = false;
      for (const raw of summaries) {
        const parsed = StoredCrashpadSummarySchema.parse(raw);
        if (seen.has(parsed.dumpId)) continue;
        seen.add(parsed.dumpId);
        state.crashpadSummaries.push(parsed);
        added = true;
      }
      if (state.crashpadSummaries.length > MAX_STORED_CRASH_RECORDS) {
        state.crashpadSummaries.splice(
          0,
          state.crashpadSummaries.length - MAX_STORED_CRASH_RECORDS,
        );
      }
      if (added) {
        await this.save(state);
      }
      return state.crashpadSummaries.map((s) => ({ ...s, topFrames: [...s.topFrames] }));
    });
  }

  /** Lists sealed zero-PII Crashpad summaries without writing on cold boot. */
  listCrashpadSummaries(): Promise<CrashpadSummary[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return state.crashpadSummaries.map((s) => ({ ...s, topFrames: [...s.topFrames] }));
    });
  }

  previewCrashReport(
    crashId?: string,
    forbiddenLiterals: readonly string[] = [],
  ): Promise<CrashReportPreview | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const record = crashId
        ? state.crashRecords.find((r) => r.id === crashId)
        : state.crashRecords[state.crashRecords.length - 1];
      if (!record) return null;
      return buildCrashReportPreview(record, { nowMs: this.nowMs, forbiddenLiterals });
    });
  }

  /**
   * Exports or uploads a previewed crash report ONLY when:
   * 1. `crashReportsEnabled === true` (opt-in active)
   * 2. Independent live `auditCrashReportPii()` passes (`0` PII/secret leaks)
   * 3. One-time `approvalDigest` matches `sha256(preview.serializedJson)` in constant time
   * 4. Approval digest has not already been consumed
   */
  exportApprovedReport(
    preview: CrashReportPreview,
    options: {
      approvalDigest: string;
      forbiddenLiterals?: readonly string[];
      transport?: (serializedJson: string, preview: CrashReportPreview) => Promise<void> | void;
    },
  ): Promise<ExportCrashReportResult> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      if (!state.crashReportsEnabled) {
        return {
          ok: false,
          code: "OPT_IN_DISABLED",
          reason: "Crash reporting is disabled (strictly opt-in). Enable crash reports before exporting.",
        };
      }

      const liveAudit = auditCrashReportPii(preview.serializedJson, options.forbiddenLiterals);
      if (!preview.piiAudit.passed || !liveAudit.passed) {
        return {
          ok: false,
          code: "PII_AUDIT_FAILED",
          reason: `Refused crash report export: PII/secret audit failed (${liveAudit.findings.join("; ")}).`,
          findings: liveAudit.findings,
        };
      }

      const expectedDigest = sha256Hex(preview.serializedJson);
      if (
        !constantTimeHexEqual(preview.approvalDigest, expectedDigest) ||
        !constantTimeHexEqual(options.approvalDigest, expectedDigest)
      ) {
        return {
          ok: false,
          code: "APPROVAL_DIGEST_MISMATCH",
          reason: "Refused crash report export: preview approval digest does not match payload.",
        };
      }

      if (state.consumedApprovalDigests.includes(expectedDigest)) {
        return {
          ok: false,
          code: "APPROVAL_REPLAYED",
          reason: "Refused crash report export: one-time preview approval digest was already consumed.",
        };
      }

      if (options.transport) {
        try {
          await options.transport(preview.serializedJson, preview);
        } catch (error) {
          return {
            ok: false,
            code: "TRANSPORT_ERROR",
            reason: withoutSecrets(error instanceof Error ? error.message : String(error)),
          };
        }
      }

      state.consumedApprovalDigests.push(expectedDigest);
      if (state.consumedApprovalDigests.length > 100) {
        state.consumedApprovalDigests.splice(0, state.consumedApprovalDigests.length - 100);
      }
      state.approvedExportsCount += 1;
      const stored = state.crashRecords.find((r) => r.id === preview.crashId);
      if (stored) {
        stored.exportedAt = new Date(this.nowMs()).toISOString();
      }
      await this.save(state);

      return {
        ok: true,
        crashId: preview.crashId,
        approvalDigest: expectedDigest,
        bytesSent: Buffer.byteLength(preview.serializedJson, "utf8"),
      };
    });
  }

  /**
   * Cryptographic erasure cascade helper: purges matching crash records from `crash-health.enc`
   * and re-seals durably via `opQueue`.
   */
  purgeCrashRecords(filter: {
    crashIds?: readonly string[];
    matchLiterals?: readonly string[];
    all?: boolean;
  }): Promise<number> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const before = state.crashRecords.length;
      if (filter.all === true) {
        state.crashRecords = [];
      } else {
        const idSet = new Set(filter.crashIds ?? []);
        const matcher = compileErasureTokenMatcher(filter.matchLiterals);
        state.crashRecords = state.crashRecords.filter((rec) => {
          if (idSet.has(rec.id)) return false;
          if (matcher.tokens.length > 0 && matcher.matches(JSON.stringify(rec))) return false;
          return true;
        });
      }
      const purged = before - state.crashRecords.length;
      if (purged > 0) {
        await this.save(state);
      }
      return purged;
    });
  }
}
