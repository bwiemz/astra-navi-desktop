import { execFile } from "node:child_process";
import {
  constants as cryptoConstants,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  parseFido2TokenListDevicePaths,
  runFido2CliCommand,
  runLinuxUsbFido2Assertion,
  runLinuxUsbFido2Registration,
} from "./linuxFido2Token.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";
import {
  AUTH_DATA_FLAG_AT,
  AUTH_DATA_FLAG_BE,
  AUTH_DATA_FLAG_BS,
  AUTH_DATA_FLAG_ED,
  AUTH_DATA_FLAG_UP,
  AUTH_DATA_FLAG_UV,
  buildWebAuthnPrfSalt,
  COSE_ALG_EDDSA,
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  coseKeyMapToPublicKey,
  decodeBase64UrlStrict,
  decodeCborItem,
  DEFAULT_WEBAUTHN_RP_ID,
  deriveKeyFromWebAuthnPrf,
  encodeCbor,
  extractAuthenticatorDataFromAttestationObject,
  parseAuthenticatorData,
  publicKeyPemToCoseKeyBuffer,
  REAL_HARDWARE_TRANSPORTS,
  sha256Bytes,
  type ParsedAuthenticatorData,
  type RealHardwareTransport,
  type SupportedCoseAlg,
  type WebAuthnAssertionPayload,
  type WebAuthnPrfPurpose,
  type WebAuthnRegistrationPayload,
} from "./webAuthnCborCose.ts";

/**
 * Roadmap v8 Phase `v8.0` Track 2 — Hardware Presence Authentication
 * (`W3C WebAuthn Level 3` with `prf` Extension + OS TPM / Secure Enclave / FIDO2 Probing).
 *
 * Security Invariants (Fail-Closed):
 * - Real W3C WebAuthn L3 cryptography (`ES256` / `Ed25519` / `RS256`) + CBOR/COSE_Key parsing.
 * - Constant-time `rpIdHash`, exact `origin`, `crossOrigin !== true`, single-use 256-bit
 *   challenges with immediate consumption, mandatory `UP=1` + `UV=1`, and monotonic `signCount`.
 * - Deterministic HKDF-SHA256 `prf` key derivation with zeroization of intermediate buffers.
 * - Kill Criterion: once enrolled with `hardwareLockRequired: true`, passphrase/software bypass
 *   attempts fail closed (`HARDWARE_LOCK_BYPASS_REFUSED`).
 * - Cold-boot invariant (`CLM-60`): strictly lazy — ZERO disk writes until explicit mutation.
 */

export {
  AUTH_DATA_FLAG_AT, AUTH_DATA_FLAG_BE, AUTH_DATA_FLAG_BS, AUTH_DATA_FLAG_ED,
  AUTH_DATA_FLAG_UP, AUTH_DATA_FLAG_UV, buildWebAuthnPrfSalt,
  COSE_ALG_EDDSA, COSE_ALG_ES256, COSE_ALG_RS256, coseKeyMapToPublicKey,
  decodeCborItem, DEFAULT_WEBAUTHN_RP_ID, deriveKeyFromWebAuthnPrf, encodeCbor,
  extractAuthenticatorDataFromAttestationObject, parseAuthenticatorData,
  parseFido2TokenListDevicePaths, publicKeyPemToCoseKeyBuffer, REAL_HARDWARE_TRANSPORTS,
  runLinuxUsbFido2Assertion, runLinuxUsbFido2Registration,
  type ParsedAuthenticatorData, type RealHardwareTransport, type SupportedCoseAlg,
  type WebAuthnPrfPurpose,
};

const execFileAsync = promisify(execFile);

export const HARDWARE_PRESENCE_AUTH_SEALED_FILE = "hardware-presence-auth.enc" as const;
export const DEFAULT_WEBAUTHN_ORIGIN = "https://astra-navi.local" as const;
export const WEBAUTHN_CHALLENGE_DEFAULT_TTL_MS = 120_000 as const;
export const WEBAUTHN_CHALLENGE_MAX_TTL_MS = 300_000 as const;
export const WEBAUTHN_ELEVATION_DEFAULT_TTL_MS = 300_000 as const;
export const WEBAUTHN_ELEVATION_MAX_TTL_MS = 900_000 as const;

export type HardwareCapabilityAvailability =
  | "available"
  | "permission_denied"
  | "not_present";

export type HardwarePresenceErrorCode =
  | "WEBAUTHN_MALFORMED"
  | "WEBAUTHN_CHALLENGE_UNKNOWN"
  | "WEBAUTHN_CHALLENGE_EXPIRED"
  | "WEBAUTHN_CHALLENGE_REPLAYED"
  | "WEBAUTHN_TYPE_MISMATCH"
  | "WEBAUTHN_ORIGIN_MISMATCH"
  | "WEBAUTHN_RELAY_CROSS_ORIGIN"
  | "WEBAUTHN_RP_ID_MISMATCH"
  | "WEBAUTHN_UP_REQUIRED"
  | "WEBAUTHN_UV_REQUIRED"
  | "WEBAUTHN_CREDENTIAL_UNKNOWN"
  | "WEBAUTHN_CREDENTIAL_DUPLICATE"
  | "WEBAUTHN_UNSUPPORTED_ALG"
  | "WEBAUTHN_INVALID_SIGNATURE"
  | "WEBAUTHN_SIGN_COUNT_ROLLBACK"
  | "WEBAUTHN_PRF_INVALID_OUTPUT"
  | "WEBAUTHN_PRF_NOT_SUPPORTED"
  | "VIRTUAL_AUTHENTICATOR_FORBIDDEN"
  | "HARDWARE_AUTHENTICATOR_UNAVAILABLE"
  | "HARDWARE_LOCK_BYPASS_REFUSED"
  | "HARDWARE_ELEVATION_EXPIRED";

export interface HardwareProbeCapability {
  readonly kind: "tpm2" | "fido2" | "windows_hello" | "secure_enclave";
  readonly availability: HardwareCapabilityAvailability;
  readonly detail: string;
  readonly devicePaths?: readonly string[];
}

export interface HardwarePresenceProbeReport {
  readonly platform: NodeJS.Platform;
  readonly probedAt: string;
  readonly primaryMode:
    | "hardware_tpm_or_enclave"
    | "hardware_fido2"
    | "permission_restricted_hardware"
    | "passphrase_fallback";
  readonly passphraseFallbackAvailable: boolean;
  readonly hardwareReady: boolean;
  readonly capabilities: readonly HardwareProbeCapability[];
  readonly summary: string;
}

export interface HardwareProbeCommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string | number | null;
}

export interface HardwareProbeEnv {
  readonly platform?: NodeJS.Platform;
  readonly accessPath?: (path: string, mode: number) => void;
  readonly readTextFile?: (path: string) => string;
  readonly readLinkPath?: (path: string) => string;
  readonly runCommand?: (
    cmd: string,
    args: readonly string[],
    timeoutMs: number,
    stdin?: string,
  ) => Promise<HardwareProbeCommandResult>;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

export interface WebAuthnChallengeRecord {
  readonly challengeId: string;
  readonly challengeB64u: string;
  readonly kind: "registration" | "assertion";
  readonly rpId: string;
  readonly expectedOrigin: string;
  readonly purpose?: WebAuthnPrfPurpose;
  readonly contextId?: string;
  readonly prfSaltB64u?: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface EnrolledHardwareAuthenticator {
  readonly credentialIdB64u: string;
  readonly label: string;
  readonly transport: RealHardwareTransport;
  readonly coseAlg: SupportedCoseAlg;
  readonly publicKeyPem: string;
  readonly publicKeyCoseB64u: string;
  readonly aaguidHex: string;
  readonly signCount: number;
  readonly prfEnabled: boolean;
  readonly userVerifiedEnrolled: boolean;
  readonly rpId: string;
  readonly origin: string;
  readonly enrolledAt: string;
  readonly lastUsedAt: string | null;
}

export type WebAuthnRegistrationSubmission = WebAuthnRegistrationPayload;
export type WebAuthnAssertionSubmission = WebAuthnAssertionPayload;

export interface WebAuthnRegistrationResult {
  readonly ok: boolean;
  readonly errorCode?: HardwarePresenceErrorCode;
  readonly reason: string;
  readonly authenticator?: EnrolledHardwareAuthenticator;
}

export interface WebAuthnElevationReceipt {
  readonly receiptId: string;
  readonly credentialIdB64u: string;
  readonly authenticatorLabel: string;
  readonly purpose: WebAuthnPrfPurpose;
  readonly contextId: string;
  readonly rpId: string;
  readonly origin: string;
  readonly signCount: number;
  readonly userPresent: boolean;
  readonly userVerified: boolean;
  readonly prfDerivedKeyFingerprintSha256: string | null;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface WebAuthnAssertionResult {
  readonly ok: boolean;
  readonly errorCode?: HardwarePresenceErrorCode;
  readonly reason: string;
  readonly authenticator?: EnrolledHardwareAuthenticator;
  readonly receipt?: WebAuthnElevationReceipt;
  readonly derivedKey?: Buffer;
}

export interface HardwareLockPolicyRequest {
  readonly action: WebAuthnPrfPurpose;
  readonly method: "webauthn_uv_proof" | "passphrase_fallback" | "software_prompt";
  readonly receiptId?: string;
  readonly expectedContextId?: string;
  readonly passphraseVerified?: boolean;
}

export interface HardwareLockPolicyDecision {
  readonly allowed: boolean;
  readonly code:
    | "ALLOWED_WEBAUTHN_UV"
    | "ALLOWED_PASSPHRASE_FALLBACK"
    | "HARDWARE_LOCK_BYPASS_REFUSED"
    | "WEBAUTHN_UV_REQUIRED"
    | "HARDWARE_ELEVATION_EXPIRED";
  readonly reason: string;
  readonly hardwareLockRequired: boolean;
  readonly enrolledCount: number;
  readonly receipt?: WebAuthnElevationReceipt;
}

export interface HardwareAuthAuditEntry {
  readonly at: string;
  readonly event:
    | "enroll"
    | "revoke"
    | "policy_toggle"
    | "assert_ok"
    | "assert_denied"
    | "lock_bypass_refused";
  readonly detail: string;
}

export interface HardwarePresenceSnapshot {
  readonly rpId: string;
  readonly origin: string;
  readonly hardwareLockRequired: boolean;
  readonly enrolledCount: number;
  readonly authenticators: readonly Omit<EnrolledHardwareAuthenticator, "publicKeyCoseB64u">[];
  readonly activeElevations: readonly WebAuthnElevationReceipt[];
  readonly recentAudit: readonly HardwareAuthAuditEntry[];
}

const MAX_AUDIT_ENTRIES = 48;

const EnrolledAuthenticatorSchema = z.object({
  credentialIdB64u: z.string().min(8).max(512),
  label: z.string().min(1).max(120),
  transport: z.enum(REAL_HARDWARE_TRANSPORTS),
  coseAlg: z.union([
    z.literal(COSE_ALG_ES256),
    z.literal(COSE_ALG_EDDSA),
    z.literal(COSE_ALG_RS256),
  ]),
  publicKeyPem: z.string().min(32).max(4096),
  publicKeyCoseB64u: z.string().min(8).max(4096),
  aaguidHex: z.string().regex(/^[0-9a-f]{32}$/),
  signCount: z.number().int().min(0).max(0xffff_ffff),
  prfEnabled: z.boolean(),
  userVerifiedEnrolled: z.boolean(),
  rpId: z.string().min(1).max(255),
  origin: z.string().min(1).max(512),
  enrolledAt: z.string().min(1).max(64),
  lastUsedAt: z.string().min(1).max(64).nullable(),
});

const AuditEntrySchema = z.object({
  at: z.string().min(1).max(64),
  event: z.enum([
    "enroll",
    "revoke",
    "policy_toggle",
    "assert_ok",
    "assert_denied",
    "lock_bypass_refused",
  ]),
  detail: z.string().min(1).max(240),
});

const HardwarePresenceDiskStateSchema = z.object({
  schemaVersion: z.literal(1),
  hardwareLockRequired: z.boolean().default(false),
  authenticators: z.array(EnrolledAuthenticatorSchema).max(32).default([]),
  recentAudit: z.array(AuditEntrySchema).max(MAX_AUDIT_ENTRIES).default([]),
});

type HardwarePresenceDiskState = z.infer<typeof HardwarePresenceDiskStateSchema>;

function constantTimeBufferEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    const dummy = Buffer.alloc(Math.max(1, a.length));
    timingSafeEqual(dummy, dummy);
    return false;
  }
  return timingSafeEqual(a, b);
}

function constantTimeStringEqual(a: string, b: string): boolean {
  return constantTimeBufferEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\u0000")) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "app:" && parsed.protocol !== "http:") {
      return null;
    }
    if (
      parsed.protocol === "http:" &&
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "127.0.0.1"
    ) {
      return null;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    return parsed.origin === "null" ? `${parsed.protocol}//${parsed.host}` : parsed.origin;
  } catch {
    return null;
  }
}

async function defaultRunCommand(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
  stdin?: string,
): Promise<HardwareProbeCommandResult> {
  if (stdin !== undefined) return runFido2CliCommand(cmd, args, timeoutMs, stdin);
  try {
    const { stdout, stderr } = await execFileAsync(cmd, [...args], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
    });
    return { ok: true, stdout: String(stdout), stderr: String(stderr), code: 0 };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: string | number;
    };
    return {
      ok: false,
      stdout: err.stdout ? String(err.stdout) : "",
      stderr: err.stderr ? String(err.stderr) : err.message,
      code: err.code ?? null,
    };
  }
}

/**
 * Probes host OS hardware presence capabilities cleanly without throwing:
 * Linux (`/dev/tpmrm0`, sysfs TPM 2.0 identity, `tpm2_getcap`, `fido2-token -L`),
 * Windows (TPM/Windows Hello), and macOS (Secure Enclave/Touch ID).
 */
export async function probeHardwarePresenceCapabilities(
  env: HardwareProbeEnv = {},
): Promise<HardwarePresenceProbeReport> {
  const platform = env.platform ?? process.platform;
  const now = env.now ?? (() => new Date());
  const accessPath = env.accessPath ?? ((p: string, mode: number) => accessSync(p, mode));
  const readTextFile = env.readTextFile ?? ((p: string) => readFileSync(p, "utf8"));
  const readLinkPath = env.readLinkPath ?? ((p: string) => readlinkSync(p));
  const runCommand = env.runCommand ?? defaultRunCommand;
  const capabilities: HardwareProbeCapability[] = [];

  if (platform === "linux") {
    let tpmDeviceName = "";
    let tpmMajor = "";
    try {
      tpmMajor = readTextFile("/sys/class/tpm/tpm0/tpm_version_major").trim();
    } catch {
      // No sysfs TPM version
    }
    try {
      const parts = readLinkPath("/sys/class/tpm/tpm0/device").split("/").filter(Boolean);
      tpmDeviceName = parts[parts.length - 1] ?? "";
    } catch {
      // No sysfs TPM device symlink
    }
    const tpmIdentity = [
      tpmMajor ? `TPM ${tpmMajor}.0` : "TPM",
      tpmDeviceName ? `(${tpmDeviceName})` : "",
    ]
      .filter(Boolean)
      .join(" ");

    let tpmAvailability: HardwareCapabilityAvailability = "not_present";
    let tpmDetail = "No Linux TPM 2.0 device (/dev/tpmrm0) detected.";
    try {
      accessPath("/dev/tpmrm0", fsConstants.R_OK | fsConstants.W_OK);
      tpmAvailability = "available";
      tpmDetail = `${tpmIdentity} accessible at /dev/tpmrm0.`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") {
        tpmAvailability = "permission_denied";
        tpmDetail = `${tpmIdentity} detected at /dev/tpmrm0 (EACCES for current non-tss user).`;
      } else if (tpmMajor === "2" || tpmDeviceName) {
        tpmAvailability = "permission_denied";
        tpmDetail = `${tpmIdentity} present in sysfs; /dev/tpmrm0 unavailable (${code ?? "error"}).`;
      }
    }
    if (tpmAvailability === "available") {
      const capRes = await runCommand("tpm2_getcap", ["properties-fixed"], 1_500);
      if (capRes.ok && capRes.stdout.trim()) {
        tpmDetail = `${tpmIdentity} verified live via /dev/tpmrm0 + tpm2_getcap.`;
      }
    }
    capabilities.push({ kind: "tpm2", availability: tpmAvailability, detail: tpmDetail });

    const fidoRes = await runCommand("fido2-token", ["-L"], 1_500);
    if (fidoRes.ok) {
      const lines = fidoRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const devicePaths = parseFido2TokenListDevicePaths(fidoRes.stdout);
      capabilities.push(
        lines.length > 0
          ? {
              kind: "fido2",
              availability: "available",
              detail: `Detected ${lines.length} FIDO2/CTAP2 authenticator(s) via fido2-token.`,
              ...(devicePaths.length > 0 ? { devicePaths } : {}),
            }
          : {
              kind: "fido2",
              availability: "not_present",
              detail: "fido2-token available; 0 USB/NFC FIDO2 keys currently attached.",
            },
      );
    } else if (fidoRes.code === "EACCES") {
      capabilities.push({
        kind: "fido2",
        availability: "permission_denied",
        detail: "FIDO2 hidraw access denied (udev rules required).",
      });
    } else {
      capabilities.push({
        kind: "fido2",
        availability: "not_present",
        detail: "No physical USB FIDO2 key detected (fido2-token CLI not installed or no token attached).",
      });
    }
  } else if (platform === "win32") {
    let psPath: string | null;
    try { psPath = windowsSystemProgram("powershell.exe", env.processEnv); } catch { psPath = null; }
    const tpmRes = psPath
      ? await runCommand(psPath, ["-NoProfile", "-NonInteractive", "-Command", "try { $t = Get-Tpm; if ($t.TpmPresent -and $t.TpmReady) { 'TPM_READY' } elseif ($t.TpmPresent) { 'TPM_PRESENT' } else { 'TPM_ABSENT' } } catch { 'TPM_ACCESS_DENIED' }"], 2_500)
      : { ok: false, stdout: "", stderr: "SystemRoot unavailable", code: "ENOENT" };
    const out = tpmRes.stdout.trim();
    capabilities.push(
      out.includes("TPM_READY")
        ? {
            kind: "windows_hello",
            availability: "available",
            detail: "Windows TPM 2.0 / Windows Hello platform authenticator ready.",
          }
        : out.includes("TPM_ACCESS_DENIED")
          ? {
              kind: "windows_hello",
              availability: "permission_denied",
              detail: "Windows TPM status requires elevated query; WebAuthn user-mode APIs available when Hello is enrolled.",
            }
          : {
              kind: "windows_hello",
              availability: "not_present",
              detail: "Windows TPM / Windows Hello not reported ready on this host.",
            },
    );
  } else if (platform === "darwin") {
    const bioRes = await runCommand("bioutil", ["-r"], 1_500);
    capabilities.push(
      bioRes.ok && /Touch ID|Biometrics/i.test(bioRes.stdout)
        ? {
            kind: "secure_enclave",
            availability: "available",
            detail: "macOS Secure Enclave / Touch ID capability reported by bioutil.",
          }
        : {
            kind: "secure_enclave",
            availability: "not_present",
            detail: "macOS Touch ID / Secure Enclave biometrics not active or unavailable.",
          },
    );
  } else {
    capabilities.push({
      kind: "fido2",
      availability: "not_present",
      detail: `Platform "${platform}" has no native TPM/Enclave probe; local passphrase fallback active.`,
    });
  }

  const hasAvailableTpmOrEnclave = capabilities.some(
    (c) =>
      (c.kind === "tpm2" || c.kind === "windows_hello" || c.kind === "secure_enclave") &&
      c.availability === "available",
  );
  const hasAvailableFido2 = capabilities.some(
    (c) => c.kind === "fido2" && c.availability === "available",
  );
  const hasPermissionDenied = capabilities.some((c) => c.availability === "permission_denied");
  const primaryMode = hasAvailableTpmOrEnclave
    ? "hardware_tpm_or_enclave"
    : hasAvailableFido2
      ? "hardware_fido2"
      : hasPermissionDenied
        ? "permission_restricted_hardware"
        : "passphrase_fallback";

  return {
    platform,
    probedAt: now().toISOString(),
    primaryMode,
    passphraseFallbackAvailable: true,
    hardwareReady: hasAvailableTpmOrEnclave || hasAvailableFido2,
    capabilities,
    summary: capabilities.map((c) => `${c.kind}:${c.availability}`).join(" · "),
  };
}

export interface HardwarePresenceAuthManagerOptions {
  readonly dataDir?: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly rpId?: string;
  readonly origin?: string;
  readonly now?: () => Date;
}

export class HardwarePresenceAuthManager {
  readonly rpId: string;
  readonly origin: string;
  private readonly now: () => Date;
  private readonly doc: SealedDocument | null;
  private loaded = false;
  private state: HardwarePresenceDiskState = {
    schemaVersion: 1,
    hardwareLockRequired: false,
    authenticators: [],
    recentAudit: [],
  };
  private readonly pendingChallenges = new Map<string, WebAuthnChallengeRecord>();
  private readonly consumedChallenges = new Map<string, number>();
  private readonly activeElevations = new Map<string, WebAuthnElevationReceipt>();

  constructor(options: HardwarePresenceAuthManagerOptions = {}) {
    const rpId = options.rpId?.trim() || DEFAULT_WEBAUTHN_RP_ID;
    const normalizedOrigin = normalizeOrigin(options.origin ?? DEFAULT_WEBAUTHN_ORIGIN);
    if (!normalizedOrigin) {
      throw new Error(`Invalid WebAuthn origin "${String(options.origin)}".`);
    }
    this.rpId = rpId;
    this.origin = normalizedOrigin;
    this.now = options.now ?? (() => new Date());
    this.doc = options.dataDir
      ? new SealedDocument(
          join(options.dataDir, "hardware-presence-auth.json"),
          options.encryptedStore ?? null,
          HARDWARE_PRESENCE_AUTH_SEALED_FILE,
        )
      : null;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.doc) {
      this.loaded = true;
      return;
    }
    const raw = await this.doc.read();
    if (raw === null) {
      this.loaded = true;
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Failed to parse ${HARDWARE_PRESENCE_AUTH_SEALED_FILE}: ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
    // Purge any legacy virtual_ctap2 software entries found on disk so nobody can ever be locked out.
    let sanitizedJson: unknown = parsedJson;
    if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
      const rawObj = parsedJson as Record<string, unknown>;
      if (Array.isArray(rawObj["authenticators"])) {
        const before = rawObj["authenticators"] as unknown[];
        const realOnly = before.filter(
          (entry) =>
            !(
              entry &&
              typeof entry === "object" &&
              (entry as Record<string, unknown>)["transport"] === "virtual_ctap2"
            ),
        );
        if (realOnly.length !== before.length) {
          sanitizedJson = {
            ...rawObj,
            authenticators: realOnly,
            hardwareLockRequired:
              realOnly.length === 0 ? false : rawObj["hardwareLockRequired"] === true,
          };
        }
      }
    }
    const parsed = HardwarePresenceDiskStateSchema.safeParse(sanitizedJson);
    if (!parsed.success) {
      throw new Error(
        `Invalid schema in ${HARDWARE_PRESENCE_AUTH_SEALED_FILE}: ${parsed.error.message}`,
      );
    }
    this.state = {
      ...parsed.data,
      hardwareLockRequired:
        parsed.data.authenticators.length === 0 ? false : parsed.data.hardwareLockRequired,
    };
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    if (!this.doc) return;
    await this.doc.write(JSON.stringify(this.state, null, 2));
  }

  private pushAudit(event: HardwareAuthAuditEntry["event"], detail: string): void {
    const safeDetail = withoutSecrets(detail).trim().slice(0, 240);
    this.state.recentAudit = [
      { at: this.now().toISOString(), event, detail: safeDetail },
      ...this.state.recentAudit,
    ].slice(0, MAX_AUDIT_ENTRIES);
  }

  private pruneRuntimeMaps(): void {
    const nowMs = this.now().getTime();
    for (const [id, ch] of this.pendingChallenges.entries()) {
      if (ch.expiresAtMs <= nowMs) this.pendingChallenges.delete(id);
    }
    for (const [id, exp] of this.consumedChallenges.entries()) {
      if (exp <= nowMs) this.consumedChallenges.delete(id);
    }
    for (const [id, rec] of this.activeElevations.entries()) {
      if (rec.expiresAtMs <= nowMs) this.activeElevations.delete(id);
    }
  }

  releaseLockedCaches(): void {
    this.pendingChallenges.clear();
    this.activeElevations.clear();
  }

  async getSnapshot(): Promise<HardwarePresenceSnapshot> {
    await this.ensureLoaded();
    this.pruneRuntimeMaps();
    return {
      rpId: this.rpId,
      origin: this.origin,
      hardwareLockRequired: this.state.hardwareLockRequired,
      enrolledCount: this.state.authenticators.length,
      authenticators: this.state.authenticators.map((e) => ({
        credentialIdB64u: e.credentialIdB64u, label: e.label, transport: e.transport,
        coseAlg: e.coseAlg, publicKeyPem: e.publicKeyPem, aaguidHex: e.aaguidHex,
        signCount: e.signCount, prfEnabled: e.prfEnabled, userVerifiedEnrolled: e.userVerifiedEnrolled,
        rpId: e.rpId, origin: e.origin, enrolledAt: e.enrolledAt, lastUsedAt: e.lastUsedAt,
      })),
      activeElevations: [...this.activeElevations.values()],
      recentAudit: [...this.state.recentAudit],
    };
  }

  issueRegistrationChallenge(
    options: { ttlMs?: number; expectedOrigin?: string } = {},
  ): WebAuthnChallengeRecord {
    this.pruneRuntimeMaps();
    const ttlMs = Math.max(
      5_000,
      Math.min(
        WEBAUTHN_CHALLENGE_MAX_TTL_MS,
        Math.trunc(options.ttlMs ?? WEBAUTHN_CHALLENGE_DEFAULT_TTL_MS),
      ),
    );
    const expectedOrigin =
      (options.expectedOrigin ? normalizeOrigin(options.expectedOrigin) : null) ?? this.origin;
    let rpId = this.rpId;
    if (options.expectedOrigin) {
      try {
        const parsedHost = new URL(expectedOrigin).hostname.toLowerCase();
        if (parsedHost === "localhost") rpId = "localhost";
      } catch {
        // Keep default rpId.
      }
    }
    const createdAtMs = this.now().getTime();
    const record: WebAuthnChallengeRecord = {
      challengeId: `reg_${randomUUID()}`,
      challengeB64u: randomBytes(32).toString("base64url"),
      kind: "registration",
      rpId,
      expectedOrigin,
      createdAtMs,
      expiresAtMs: createdAtMs + ttlMs,
    };
    this.pendingChallenges.set(record.challengeId, record);
    return record;
  }

  issueAssertionChallenge(input: {
    purpose: WebAuthnPrfPurpose;
    contextId: string;
    ttlMs?: number;
    expectedOrigin?: string;
  }): WebAuthnChallengeRecord {
    this.pruneRuntimeMaps();
    const contextId = input.contextId.trim();
    if (!contextId || contextId.includes("\u0000")) {
      throw new Error("Assertion challenge requires non-empty contextId without NUL bytes.");
    }
    const ttlMs = Math.max(
      5_000,
      Math.min(
        WEBAUTHN_CHALLENGE_MAX_TTL_MS,
        Math.trunc(input.ttlMs ?? WEBAUTHN_CHALLENGE_DEFAULT_TTL_MS),
      ),
    );
    const expectedOrigin =
      (input.expectedOrigin ? normalizeOrigin(input.expectedOrigin) : null) ?? this.origin;
    let rpId = this.rpId;
    if (input.expectedOrigin) {
      try {
        const parsedHost = new URL(expectedOrigin).hostname.toLowerCase();
        if (parsedHost === "localhost") rpId = "localhost";
      } catch {
        // Keep default rpId.
      }
    }
    const createdAtMs = this.now().getTime();
    const record: WebAuthnChallengeRecord = {
      challengeId: `auth_${randomUUID()}`,
      challengeB64u: randomBytes(32).toString("base64url"),
      kind: "assertion",
      rpId,
      expectedOrigin,
      purpose: input.purpose,
      contextId,
      prfSaltB64u: buildWebAuthnPrfSalt(input.purpose, contextId).toString("base64url"),
      createdAtMs,
      expiresAtMs: createdAtMs + ttlMs,
    };
    this.pendingChallenges.set(record.challengeId, record);
    return record;
  }

  private takeChallenge(
    challengeId: string,
    expectedKind: "registration" | "assertion",
  ):
    | { ok: true; challenge: WebAuthnChallengeRecord }
    | { ok: false; errorCode: HardwarePresenceErrorCode; reason: string } {
    const nowMs = this.now().getTime();
    if (this.consumedChallenges.has(challengeId)) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_CHALLENGE_REPLAYED",
        reason: "Challenge has already been consumed (replay blocked).",
      };
    }
    const ch = this.pendingChallenges.get(challengeId);
    if (!ch || ch.kind !== expectedKind) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_CHALLENGE_UNKNOWN",
        reason: "Challenge is unknown or wrong ceremony kind.",
      };
    }
    if (ch.expiresAtMs <= nowMs) {
      this.pendingChallenges.delete(challengeId);
      return {
        ok: false,
        errorCode: "WEBAUTHN_CHALLENGE_EXPIRED",
        reason: "Challenge has expired.",
      };
    }
    this.pendingChallenges.delete(challengeId);
    this.consumedChallenges.set(challengeId, nowMs + WEBAUTHN_CHALLENGE_MAX_TTL_MS * 2);
    return { ok: true, challenge: ch };
  }

  private validateClientData(
    clientDataJSONB64u: string,
    expectedType: "webauthn.create" | "webauthn.get",
    challenge: WebAuthnChallengeRecord,
  ):
    | { ok: true; clientDataBuf: Buffer }
    | { ok: false; errorCode: HardwarePresenceErrorCode; reason: string } {
    const clientDataBuf = decodeBase64UrlStrict(clientDataJSONB64u);
    if (!clientDataBuf || clientDataBuf.length > 8_192) {
      return { ok: false, errorCode: "WEBAUTHN_MALFORMED", reason: "Malformed clientDataJSON base64url." };
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(clientDataBuf.toString("utf8")) as Record<string, unknown>;
    } catch {
      return { ok: false, errorCode: "WEBAUTHN_MALFORMED", reason: "clientDataJSON is invalid JSON." };
    }
    if (parsed["type"] !== expectedType) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_TYPE_MISMATCH",
        reason: `clientDataJSON.type must be "${expectedType}".`,
      };
    }
    const receivedChallenge = typeof parsed["challenge"] === "string" ? parsed["challenge"] : "";
    if (!constantTimeStringEqual(receivedChallenge, challenge.challengeB64u)) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_CHALLENGE_UNKNOWN",
        reason: "clientDataJSON.challenge does not match issued challenge.",
      };
    }
    if (parsed["crossOrigin"] === true) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_RELAY_CROSS_ORIGIN",
        reason: "Cross-origin WebAuthn relay ceremonies are strictly refused.",
      };
    }
    const receivedOrigin =
      typeof parsed["origin"] === "string" ? normalizeOrigin(parsed["origin"]) : null;
    if (!receivedOrigin || !constantTimeStringEqual(receivedOrigin, challenge.expectedOrigin)) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_ORIGIN_MISMATCH",
        reason: `Origin mismatch: expected "${challenge.expectedOrigin}".`,
      };
    }
    return { ok: true, clientDataBuf };
  }

  async completeRegistration(
    submission: WebAuthnRegistrationSubmission,
  ): Promise<WebAuthnRegistrationResult> {
    await this.ensureLoaded();
    const rawTransport = (submission as { transport?: unknown }).transport;
    if (
      rawTransport === "virtual_ctap2" ||
      (rawTransport !== "platform_tpm" &&
        rawTransport !== "platform_enclave" &&
        rawTransport !== "usb_fido2")
    ) {
      return {
        ok: false,
        errorCode: "VIRTUAL_AUTHENTICATOR_FORBIDDEN",
        reason:
          rawTransport === "virtual_ctap2"
            ? "Virtual software CTAP2 authenticators are forbidden in production; enroll a real platform TPM/Secure Enclave or USB FIDO2 authenticator."
            : `Unsupported or missing hardware authenticator transport "${String(rawTransport)}"; only platform_tpm, platform_enclave, or usb_fido2 are permitted.`,
      };
    }
    const transport: RealHardwareTransport = rawTransport;

    const taken = this.takeChallenge(submission.challengeId, "registration");
    if (!taken.ok) return { ok: false, errorCode: taken.errorCode, reason: taken.reason };
    const cdCheck = this.validateClientData(
      submission.clientDataJSONB64u,
      "webauthn.create",
      taken.challenge,
    );
    if (!cdCheck.ok) return { ok: false, errorCode: cdCheck.errorCode, reason: cdCheck.reason };

    let authDataBuf = submission.authenticatorDataB64u
      ? decodeBase64UrlStrict(submission.authenticatorDataB64u)
      : null;
    if (!authDataBuf && submission.attestationObjectB64u) {
      const attBuf = decodeBase64UrlStrict(submission.attestationObjectB64u);
      if (!attBuf) {
        return {
          ok: false,
          errorCode: "WEBAUTHN_MALFORMED",
          reason: "Malformed attestationObject base64url.",
        };
      }
      try {
        authDataBuf = extractAuthenticatorDataFromAttestationObject(attBuf);
      } catch (error) {
        return {
          ok: false,
          errorCode: "WEBAUTHN_MALFORMED",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (!authDataBuf) {
      return { ok: false, errorCode: "WEBAUTHN_MALFORMED", reason: "Malformed authenticatorData base64url." };
    }
    let parsedAuth: ParsedAuthenticatorData;
    try {
      parsedAuth = parseAuthenticatorData(authDataBuf);
    } catch (error) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_MALFORMED",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (!constantTimeBufferEqual(parsedAuth.rpIdHash, sha256Bytes(taken.challenge.rpId))) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_RP_ID_MISMATCH",
        reason: "authenticatorData.rpIdHash does not match expected RP ID.",
      };
    }
    if (!parsedAuth.userPresent) {
      return { ok: false, errorCode: "WEBAUTHN_UP_REQUIRED", reason: "Registration requires UP=1." };
    }
    if (!parsedAuth.userVerified) {
      return { ok: false, errorCode: "WEBAUTHN_UV_REQUIRED", reason: "Registration requires UV=1." };
    }
    if (!parsedAuth.attestedCredentialData) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_MALFORMED",
        reason: "Registration authenticatorData missing attestedCredentialData (AT flag).",
      };
    }
    const { credentialIdB64u, coseAlg, publicKeyPem, publicKeyCoseB64u, aaguidHex } =
      parsedAuth.attestedCredentialData;
    if (this.state.authenticators.some((a) => a.credentialIdB64u === credentialIdB64u)) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_CREDENTIAL_DUPLICATE",
        reason: "Authenticator credential ID is already enrolled.",
      };
    }

    const cleanLabel =
      withoutSecrets(submission.label).trim().slice(0, 120) || "Hardware Authenticator";
    const enrolled: EnrolledHardwareAuthenticator = {
      credentialIdB64u,
      label: cleanLabel,
      transport,
      coseAlg,
      publicKeyPem,
      publicKeyCoseB64u,
      aaguidHex,
      signCount: parsedAuth.signCount,
      prfEnabled: submission.prfSupported === true,
      userVerifiedEnrolled: true,
      rpId: taken.challenge.rpId,
      origin: taken.challenge.expectedOrigin,
      enrolledAt: this.now().toISOString(),
      lastUsedAt: null,
    };
    this.state.authenticators = [...this.state.authenticators, enrolled];
    this.pushAudit("enroll", `Enrolled ${cleanLabel} (${transport}, alg=${coseAlg}, prf=${enrolled.prfEnabled}).`);
    await this.persist();
    return {
      ok: true,
      reason: `Enrolled WebAuthn L3 authenticator "${cleanLabel}" (${transport}, UV=1, prf=${enrolled.prfEnabled}).`,
      authenticator: enrolled,
    };
  }

  async verifyAndEnrollRegistration(
    submission: WebAuthnRegistrationSubmission,
  ): Promise<WebAuthnRegistrationResult> {
    return this.completeRegistration(submission);
  }

  async verifyAssertion(
    submission: WebAuthnAssertionSubmission,
    options: { requirePrf?: boolean; elevationTtlMs?: number } = {},
  ): Promise<WebAuthnAssertionResult> {
    await this.ensureLoaded();
    const taken = this.takeChallenge(submission.challengeId, "assertion");
    if (!taken.ok) {
      this.pushAudit("assert_denied", taken.reason);
      return { ok: false, errorCode: taken.errorCode, reason: taken.reason };
    }
    const cdCheck = this.validateClientData(
      submission.clientDataJSONB64u,
      "webauthn.get",
      taken.challenge,
    );
    if (!cdCheck.ok) {
      this.pushAudit("assert_denied", cdCheck.reason);
      return { ok: false, errorCode: cdCheck.errorCode, reason: cdCheck.reason };
    }

    const credIndex = this.state.authenticators.findIndex(
      (a) => a.credentialIdB64u === submission.credentialIdB64u,
    );
    const enrolled = credIndex >= 0 ? this.state.authenticators[credIndex] : undefined;
    if (!enrolled) {
      const reason = "Credential ID is not enrolled in this vault.";
      this.pushAudit("assert_denied", reason);
      return { ok: false, errorCode: "WEBAUTHN_CREDENTIAL_UNKNOWN", reason };
    }

    const authDataBuf = decodeBase64UrlStrict(submission.authenticatorDataB64u);
    const sigBuf = decodeBase64UrlStrict(submission.signatureB64u);
    if (!authDataBuf || !sigBuf) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_MALFORMED",
        reason: "Malformed authenticatorData or signature base64url.",
      };
    }
    let parsedAuth: ParsedAuthenticatorData;
    try {
      parsedAuth = parseAuthenticatorData(authDataBuf);
    } catch (error) {
      return {
        ok: false,
        errorCode: "WEBAUTHN_MALFORMED",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    if (!constantTimeBufferEqual(parsedAuth.rpIdHash, sha256Bytes(taken.challenge.rpId))) {
      this.pushAudit("assert_denied", "rpIdHash mismatch.");
      return {
        ok: false,
        errorCode: "WEBAUTHN_RP_ID_MISMATCH",
        reason: "authenticatorData.rpIdHash does not match expected RP ID.",
      };
    }
    if (!parsedAuth.userPresent) {
      this.pushAudit("assert_denied", "UP=0 rejected.");
      return { ok: false, errorCode: "WEBAUTHN_UP_REQUIRED", reason: "Assertion rejected: UP=0." };
    }
    if (!parsedAuth.userVerified) {
      this.pushAudit("assert_denied", "UV=0 rejected.");
      return {
        ok: false,
        errorCode: "WEBAUTHN_UV_REQUIRED",
        reason: "Assertion rejected: User Verification (UV) bit is 0 (fail-closed).",
      };
    }
    if (
      (enrolled.signCount > 0 || parsedAuth.signCount > 0) &&
      parsedAuth.signCount <= enrolled.signCount
    ) {
      const reason = `signCount rollback/clone detected (incoming=${parsedAuth.signCount} <= stored=${enrolled.signCount}).`;
      this.pushAudit("assert_denied", reason);
      return { ok: false, errorCode: "WEBAUTHN_SIGN_COUNT_ROLLBACK", reason };
    }

    const signedData = Buffer.concat([authDataBuf, sha256Bytes(cdCheck.clientDataBuf)]);
    const pubKey = createPublicKey(enrolled.publicKeyPem);
    let sigValid = false;
    try {
      if (enrolled.coseAlg === COSE_ALG_ES256) {
        sigValid = cryptoVerify("sha256", signedData, { key: pubKey, dsaEncoding: "der" }, sigBuf);
      } else if (enrolled.coseAlg === COSE_ALG_EDDSA) {
        sigValid = cryptoVerify(null, signedData, pubKey, sigBuf);
      } else if (enrolled.coseAlg === COSE_ALG_RS256) {
        sigValid = cryptoVerify(
          "sha256",
          signedData,
          { key: pubKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
          sigBuf,
        );
      }
    } catch {
      sigValid = false;
    }
    if (!sigValid) {
      this.pushAudit("assert_denied", "Cryptographic assertion signature invalid.");
      return {
        ok: false,
        errorCode: "WEBAUTHN_INVALID_SIGNATURE",
        reason: "WebAuthn cryptographic signature verification failed.",
      };
    }

    let derivedKey: Buffer | undefined;
    let prfDerivedKeyFingerprintSha256: string | null = null;
    if (options.requirePrf || submission.prfOutputFirstB64u !== undefined) {
      if (!enrolled.prfEnabled) {
        return {
          ok: false,
          errorCode: "WEBAUTHN_PRF_NOT_SUPPORTED",
          reason: "Authenticator was not enrolled with WebAuthn L3 prf support.",
        };
      }
      if (!submission.prfOutputFirstB64u) {
        return {
          ok: false,
          errorCode: "WEBAUTHN_PRF_INVALID_OUTPUT",
          reason: "WebAuthn L3 prf extension output is required but missing.",
        };
      }
      const prfRaw = decodeBase64UrlStrict(submission.prfOutputFirstB64u);
      if (!prfRaw || prfRaw.length !== 32) {
        return {
          ok: false,
          errorCode: "WEBAUTHN_PRF_INVALID_OUTPUT",
          reason: "WebAuthn L3 prf output must decode to exactly 32 bytes.",
        };
      }
      try {
        const derived = deriveKeyFromWebAuthnPrf({
          prfOutputBytes: prfRaw,
          purpose: taken.challenge.purpose ?? "vault-unlock",
          contextId: taken.challenge.contextId ?? "default",
          credentialIdB64u: enrolled.credentialIdB64u,
          rpId: taken.challenge.rpId,
        });
        derivedKey = derived.derivedKey;
        prfDerivedKeyFingerprintSha256 = derived.keyFingerprintSha256;
      } finally {
        prfRaw.fill(0);
      }
    }

    const updatedAuth: EnrolledHardwareAuthenticator = {
      ...enrolled,
      signCount: parsedAuth.signCount,
      lastUsedAt: this.now().toISOString(),
    };
    this.state.authenticators = this.state.authenticators.map((item, idx) =>
      idx === credIndex ? updatedAuth : item,
    );

    const issuedAtMs = this.now().getTime();
    const elevationTtlMs = Math.max(
      10_000,
      Math.min(
        WEBAUTHN_ELEVATION_MAX_TTL_MS,
        Math.trunc(options.elevationTtlMs ?? WEBAUTHN_ELEVATION_DEFAULT_TTL_MS),
      ),
    );
    const receipt: WebAuthnElevationReceipt = {
      receiptId: `elev_${randomUUID()}`,
      credentialIdB64u: updatedAuth.credentialIdB64u,
      authenticatorLabel: updatedAuth.label,
      purpose: taken.challenge.purpose ?? "vault-unlock",
      contextId: taken.challenge.contextId ?? "default",
      rpId: taken.challenge.rpId,
      origin: taken.challenge.expectedOrigin,
      signCount: updatedAuth.signCount,
      userPresent: true,
      userVerified: true,
      prfDerivedKeyFingerprintSha256,
      issuedAtMs,
      expiresAtMs: issuedAtMs + elevationTtlMs,
    };
    this.activeElevations.set(receipt.receiptId, receipt);
    this.pushAudit(
      "assert_ok",
      `Verified UV=1 presence for ${receipt.purpose} via ${updatedAuth.label} (signCount=${updatedAuth.signCount}).`,
    );
    await this.persist();
    return {
      ok: true,
      reason: `Verified WebAuthn L3 hardware presence (UV=1, signCount=${updatedAuth.signCount}).`,
      authenticator: updatedAuth,
      receipt,
      ...(derivedKey ? { derivedKey } : {}),
    };
  }

  async setHardwareLockRequired(required: boolean): Promise<{
    ok: boolean;
    hardwareLockRequired: boolean;
    reason: string;
  }> {
    await this.ensureLoaded();
    const next = required === true;
    if (next && this.state.authenticators.length === 0) {
      return {
        ok: false,
        hardwareLockRequired: this.state.hardwareLockRequired,
        reason: "Enroll at least one WebAuthn L3 hardware authenticator before enabling fail-closed hardware lock.",
      };
    }
    this.state.hardwareLockRequired = next;
    this.pushAudit(
      "policy_toggle",
      next
        ? "Enabled fail-closed hardware lock (passphrase/software bypass refused)."
        : "Disabled mandatory hardware lock (local passphrase fallback permitted).",
    );
    await this.persist();
    return {
      ok: true,
      hardwareLockRequired: next,
      reason: next
        ? "Hardware lock active: software prompts and passphrase shortcuts are refused."
        : "Hardware lock disabled: local passphrase fallback permitted.",
    };
  }

  async revokeAuthenticator(credentialIdB64u: string): Promise<{ ok: boolean; reason: string }> {
    await this.ensureLoaded();
    const existing = this.state.authenticators.find((a) => a.credentialIdB64u === credentialIdB64u);
    if (!existing) return { ok: false, reason: "Authenticator credential ID not found." };
    this.state.authenticators = this.state.authenticators.filter(
      (a) => a.credentialIdB64u !== credentialIdB64u,
    );
    for (const [id, rec] of this.activeElevations.entries()) {
      if (rec.credentialIdB64u === credentialIdB64u) this.activeElevations.delete(id);
    }
    if (this.state.authenticators.length === 0 && this.state.hardwareLockRequired) {
      this.state.hardwareLockRequired = false;
    }
    this.pushAudit("revoke", `Revoked authenticator "${existing.label}".`);
    await this.persist();
    return { ok: true, reason: `Revoked authenticator "${existing.label}".` };
  }

  async evaluateAuthPolicy(request: HardwareLockPolicyRequest): Promise<HardwareLockPolicyDecision> {
    await this.ensureLoaded();
    this.pruneRuntimeMaps();
    const enrolledCount = this.state.authenticators.length;
    const hardwareLockActive = this.state.hardwareLockRequired && enrolledCount > 0;

  const failPolicy = (
    code: HardwareLockPolicyDecision["code"],
    reason: string,
    hwLock = hardwareLockActive,
  ): HardwareLockPolicyDecision => ({
    allowed: false,
    code,
    reason,
    hardwareLockRequired: hwLock,
    enrolledCount,
  });

    if (request.method === "webauthn_uv_proof") {
      if (!request.receiptId) return failPolicy("WEBAUTHN_UV_REQUIRED", "Missing WebAuthn L3 UV=1 elevation receipt.");
      const receipt = this.activeElevations.get(request.receiptId);
      if (!receipt || receipt.expiresAtMs <= this.now().getTime()) {
        return failPolicy("HARDWARE_ELEVATION_EXPIRED", "WebAuthn L3 elevation receipt is missing or expired.");
      }
      if (!receipt.userVerified || !receipt.userPresent || receipt.purpose !== request.action) {
        return failPolicy("WEBAUTHN_UV_REQUIRED", `WebAuthn L3 receipt does not authorize "${request.action}" with UV=1.`);
      }
      if (
        request.expectedContextId &&
        !constantTimeStringEqual(receipt.contextId, request.expectedContextId)
      ) {
        return failPolicy("WEBAUTHN_UV_REQUIRED", "WebAuthn L3 receipt contextId mismatch.");
      }
      return {
        allowed: true,
        code: "ALLOWED_WEBAUTHN_UV",
        reason: `Authorized "${request.action}" via WebAuthn L3 UV=1 hardware proof (${receipt.authenticatorLabel}).`,
        hardwareLockRequired: hardwareLockActive,
        enrolledCount,
        receipt,
      };
    }

    if (hardwareLockActive) {
      const reason = `HARDWARE_LOCK_BYPASS_REFUSED: "${request.method}" cannot bypass enrolled WebAuthn L3 hardware lock for "${request.action}".`;
      this.pushAudit("lock_bypass_refused", reason);
      await this.persist();
      return failPolicy("HARDWARE_LOCK_BYPASS_REFUSED", reason, true);
    }

    if (request.method === "passphrase_fallback" && request.passphraseVerified === true) {
      return {
        allowed: true,
        code: "ALLOWED_PASSPHRASE_FALLBACK",
        reason: `Authorized "${request.action}" via local passphrase fallback (hardware lock not enforced).`,
        hardwareLockRequired: false,
        enrolledCount,
      };
    }

    return failPolicy(
      "WEBAUTHN_UV_REQUIRED",
      `Refused "${request.method}" for "${request.action}": verified passphrase or WebAuthn UV proof required.`,
      false,
    );
  }
}
