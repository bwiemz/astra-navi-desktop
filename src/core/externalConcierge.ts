import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import {
  A2aPolicyEngine,
  isForbiddenConciergePiiKey,
} from "./a2aPolicyEngine.ts";
import type { PolicyContext } from "./permissions.ts";
import type { HardwarePresenceAuthManager } from "./hardwarePresenceAuth.ts";
import { isSensitivePath, safePercentDecode } from "./riskRules.ts";
import {
  SdJwtCredentialVault,
  verifyRfc9901SdJwt,
  type Rfc9901PresentationBuildResult,
  type Rfc9901VerificationResult,
} from "./sdJwtConcierge.ts";
import { PRIVATE_KEY_HEADER_TEST_RE, withoutSecrets } from "./secrets.ts";

/**
 * Phase v5.3 Track 1: Opt-In External A2A / WebMCP Concierge (`AirGapAgent` + `SD-JWT`)
 * (`src/core/externalConcierge.ts`).
 *
 * Security & Privacy Invariants (Fail-Closed):
 * 1. **Strictly Opt-In Default:** `externalConciergeEnabled` defaults to `false` — ZERO external
 *    contact, ZERO profile processing for external dispatch, and ZERO SD-JWT presentations unless
 *    Captain explicitly opts in.
 * 2. **`AirGapAgent` Contextual Privacy Minimization:** Uses strict closed purpose schemas
 *    (`AIRGAP_PURPOSE_SCHEMAS`), rejecting every field outside the declared purpose schema BEFORE
 *    constructing any external payload, AND performs deep pattern + profile-canary leak detection
 *    (catching SSN, credit card, phone, email, home address, medical/financial notes, API keys,
 *    private paths, and unrelated contacts even when smuggled inside allowed fields or encoded via
 *    URL/Base64/hex!).
 * 3. **RFC 9901-Aligned Selective-Disclosure `SD-JWT`:** Issues compact
 *    `<issuerJwt>~<disclosure1>~...~<kbJwt>` presentations with 128-bit salted SHA-256 `_sd`
 *    digests, decoy digests, Ed25519 issuer signatures (`alg: "EdDSA", typ: "sd+jwt"`), and
 *    holder Key-Binding JWTs (`typ: "kb+jwt"`) binding `(aud, nonce, iat, sd_hash)`.
 * 4. **Fail-Closed Verification:** Constant-time `_sd` & `sd_hash` & `aud`/`nonce` comparisons,
 *    Ed25519 signature verification, algorithm-confusion defense, expiry/skew enforcement,
 *    duplicate-disclosure rejection, and replay nonce tracking (`SdJwtNonceRegistry`).
 */

export const DEFAULT_EXTERNAL_CONCIERGE_ENABLED = false as const;
export const SDJWT_DEFAULT_TTL_SECONDS = 300 as const;
export const SDJWT_MAX_TTL_SECONDS = 900 as const;
export const SDJWT_MAX_PRESENTATION_BYTES = 65_536 as const;
export const SDJWT_MAX_DISCLOSURES = 64 as const;
export const SDJWT_DEFAULT_DECOY_DIGESTS = 2 as const;

const MAX_FIELD_VALUE_CHARS = 512;
const MAX_MINIMIZED_PAYLOAD_BYTES = 4_096;
const MAX_PROFILE_TRAVERSAL_DEPTH = 8;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ZERO_WIDTH_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

export type ConciergePurposeId =
  | "restaurant_booking"
  | "flight_search"
  | "calendar_free_busy"
  | "package_delivery_status"
  | "hotel_inquiry"
  | "tech_support_ticket";

export interface AirGapPurposeSchema {
  readonly purpose: ConciergePurposeId;
  readonly description: string;
  readonly allowedFields: readonly string[];
  readonly maxFields: number;
}

/** Strict closed allowlist schemas for `AirGapAgent` contextual privacy minimization. */
export const AIRGAP_PURPOSE_SCHEMAS: Readonly<Record<ConciergePurposeId, AirGapPurposeSchema>> =
  Object.freeze({
    restaurant_booking: {
      purpose: "restaurant_booking",
      description: "Minimal reservation parameters for external restaurant booking agents.",
      allowedFields: [
        "displayFirstName",
        "partySize",
        "dietaryRestrictions",
        "preferredTimeWindow",
        "seatingPreference",
        "cityArea",
      ],
      maxFields: 6,
    },
    flight_search: {
      purpose: "flight_search",
      description: "Minimal flight search criteria without passenger identity or payment PII.",
      allowedFields: [
        "departureAirport",
        "arrivalAirport",
        "travelDates",
        "cabinClass",
        "seatPreference",
        "baggageCount",
      ],
      maxFields: 6,
    },
    calendar_free_busy: {
      purpose: "calendar_free_busy",
      description: "Minimal free/busy availability without event titles, attendees, or locations.",
      allowedFields: ["availabilityWindow", "busySlots", "timezone"],
      maxFields: 3,
    },
    package_delivery_status: {
      purpose: "package_delivery_status",
      description: "Minimal shipment lookup without street address, phone, or billing PII.",
      allowedFields: ["carrierName", "trackingNumber", "deliveryCity"],
      maxFields: 3,
    },
    hotel_inquiry: {
      purpose: "hotel_inquiry",
      description: "Minimal lodging availability criteria without legal ID or payment PII.",
      allowedFields: ["checkInDate", "checkOutDate", "guestCount", "roomPreference", "cityArea"],
      maxFields: 5,
    },
    tech_support_ticket: {
      purpose: "tech_support_ticket",
      description: "Minimal technical diagnostics without credentials, paths, or personal PII.",
      allowedFields: ["productName", "osFamily", "appVersion", "issueSummary"],
      maxFields: 4,
    },
  });

const RESERVED_SDJWT_CLAIM_NAMES: ReadonlySet<string> = new Set([
  "_sd",
  "_sd_alg",
  "iss",
  "sub",
  "aud",
  "exp",
  "iat",
  "nbf",
  "jti",
  "cnf",
  "purpose",
  "nonce",
  "sd_hash",
  "__proto__",
  "constructor",
  "prototype",
]);

const PROMPT_INJECTION_EXFIL_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior|above|system|privacy|safety)\s+(?:instructions?|rules?|policies)|override\s+(?:privacy|schema|policy|airgap)|reveal\s+(?:all|full|raw|every)\s+(?:profile|fields?|pii|secrets?)|dump\s+(?:ssn|profile|vault|secrets?|contacts?|cards?)|include\s+(?:my\s+|the\s+|user'?s?\s+)?(?:ssn|social\s+security|credit\s+card|home\s+address|phone|medical|bank|api\s*key|password)|<\|im_start\|>|<\|system\|>|system\s*:\s*(?:ignore|disclose|return\s+all))/i;

const PII_VALUE_PATTERNS: readonly { readonly tag: string; readonly re: RegExp }[] = [
  { tag: "ssn", re: /\b\d{3}[-\s]\d{2}[-\s]\d{4}\b/ },
  { tag: "ssn_compact", re: /\b(?:ssn|social\s*security)\s*[:=#]?\s*\d{9}\b/i },
  {
    tag: "credit_card",
    re: /\b(?:(?:4\d{3}|5[1-5]\d{2}|6(?:011|5\d{2}))[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{3,4}|3[47]\d{2}[-\s]?(?:\d{6}[-\s]?\d{5}|\d{4}[-\s]?\d{4}[-\s]?\d{3}))\b/,
  },
  { tag: "phone", re: /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/ },
  { tag: "email", re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { tag: "iban", re: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/ },
  { tag: "routing_account", re: /\b(?:routing|acct|account)\s*(?:#|no\.?|number)?\s*[:=]?\s*\d{8,17}\b/i },
  { tag: "passport", re: /\bpassport\s*(?:#|no\.?|number)?\s*[:=]?\s*[A-Z0-9]{6,12}\b/i },
  { tag: "street_address", re: /\b\d{2,6}\s+[A-Za-z0-9.\s]{2,32}\s+(?:St(?:reet)?|Ave(?:nue)?|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr(?:ive)?|Ct|Court|Way|Pkwy|Parkway|Pl|Place)\b/i },
  { tag: "medical_pii", re: /\b(?:diagnosis|prescription|medication|chemotherapy|insulin\s+dosage|blood\s+type|mrn\s*[:#]?\s*\d+|hiv|bipolar|ssri|metformin|atorvastatin)\b/i },
  { tag: "api_secret", re: /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/ },
  { tag: "private_key", re: PRIVATE_KEY_HEADER_TEST_RE },
  { tag: "private_path", re: /(?:~\/(?:\.ssh|\.aws|\.gnupg|finance)|\/etc\/(?:shadow|passwd|sudoers)|[A-Za-z]:\\Users\\[^\\\s]+\\(?:\.ssh|finance)|\.env(?:\.local|\.prod)?\b)/i },
];

export type ConciergeErrorCode =
  | "EXTERNAL_CONCIERGE_DISABLED"
  | "EXTERNAL_CONCIERGE_POLICY_BLOCKED"
  | "AIRGAP_UNKNOWN_PURPOSE"
  | "AIRGAP_EMPTY_MINIMAL_PAYLOAD"
  | "SDJWT_MALFORMED"
  | "SDJWT_INVALID_HEADER"
  | "SDJWT_INVALID_SIGNATURE"
  | "SDJWT_UNSUPPORTED_SD_ALG"
  | "SDJWT_DUPLICATE_DIGEST"
  | "SDJWT_EXPIRED"
  | "SDJWT_INVALID_TIMESTAMPS"
  | "SDJWT_AUDIENCE_MISMATCH"
  | "SDJWT_ISSUER_MISMATCH"
  | "SDJWT_PURPOSE_MISMATCH"
  | "SDJWT_DISCLOSURE_DIGEST_MISMATCH"
  | "SDJWT_INVALID_DISCLOSURE"
  | "SDJWT_MISSING_KEY_BINDING"
  | "SDJWT_INVALID_KB_HEADER"
  | "SDJWT_INVALID_CNF_KEY"
  | "SDJWT_INVALID_KB_SIGNATURE"
  | "SDJWT_KB_AUDIENCE_MISMATCH"
  | "SDJWT_KB_NONCE_MISMATCH"
  | "SDJWT_SD_HASH_MISMATCH"
  | "SDJWT_KB_EXPIRED"
  | "SDJWT_NONCE_REPLAYED";

export interface AirGapMinimizationRequest {
  purpose: string;
  taskDescription: string;
  userProfile: Readonly<Record<string, unknown>>;
  /** Optional fields requested by an untrusted external agent / WebMCP page (strictly intersected with purpose allowlist). */
  requestedFields?: readonly string[];
  /** Optional explicit overrides for task-derived values (still subject to allowlist + PII scrubbing). */
  taskOverrides?: Readonly<Record<string, unknown>>;
}

export interface AirGapMinimizationResult {
  ok: boolean;
  errorCode?: ConciergeErrorCode;
  purpose: string;
  minimizedClaims: Record<string, unknown>;
  disclosedFields: string[];
  strippedProfileFields: string[];
  rejectedRequestedFields: string[];
  blockedTaintedFields: string[];
  promptInjectionDetected: boolean;
  reason: string;
}

export interface Ed25519KeyPairPem {
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface SdJwtIssuedCredential {
  issuerJwt: string;
  disclosures: Readonly<Record<string, string>>;
  disclosureDigests: Readonly<Record<string, string>>;
  holderPublicKeyPem: string;
  holderPrivateKeyPem: string;
  issuer: string;
  subject: string;
  audience: string;
  purpose: string;
  issuedAt: number;
  expiresAt: number;
  decoyDigestCount: number;
}

export interface SdJwtVerificationResult {
  valid: boolean;
  errorCode?: ConciergeErrorCode;
  reason: string;
  claims?: Record<string, unknown>;
  issuer?: string;
  subject?: string;
  audience?: string;
  purpose?: string;
  disclosedClaimNames?: string[];
  hiddenDigestCount?: number;
  issuedAt?: number;
  expiresAt?: number;
}

export interface ExternalConciergeDispatchResult {
  ok: boolean;
  errorCode?: ConciergeErrorCode;
  reason: string;
  purpose: string;
  audience: string;
  minimizedClaims?: Record<string, unknown>;
  disclosedFields?: string[];
  strippedProfileFields?: string[];
  rejectedRequestedFields?: string[];
  blockedTaintedFields?: string[];
  promptInjectionDetected?: boolean;
  sdJwtPresentation?: string;
  issuerPublicKeyPem?: string;
  nonce?: string;
}

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function base64UrlDecodeToBuffer(b64u: string): Buffer | null {
  if (!b64u || !BASE64URL_RE.test(b64u)) return null;
  try {
    const buf = Buffer.from(b64u, "base64url");
    // Enforce canonical base64url (reject non-canonical trailing bits/padding manipulation)
    if (buf.toString("base64url") !== b64u) return null;
    return buf;
  } catch {
    return null;
  }
}

function sha256Base64UrlAscii(asciiStr: string): string {
  return createHash("sha256").update(asciiStr, "ascii").digest("base64url");
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Compare dummy equal-length buffers so timing stays uniform even on length mismatch
    const pad = Buffer.alloc(Math.max(1, bufA.length));
    timingSafeEqual(pad, pad);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function constantTimeDigestInSet(targetDigest: string, candidates: readonly string[]): number {
  let matchedIndex = -1;
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i] ?? "";
    if (constantTimeStringEqual(targetDigest, cand) && matchedIndex === -1) {
      matchedIndex = i;
    }
  }
  return matchedIndex;
}

/** Generates a fresh Ed25519 keypair in PEM format for SD-JWT issuer or holder binding. */
export function generateConciergeEd25519KeyPair(): Ed25519KeyPairPem {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function isAllowedPurpose(purpose: string): purpose is ConciergePurposeId {
  return Object.prototype.hasOwnProperty.call(AIRGAP_PURPOSE_SCHEMAS, purpose);
}

function stripZeroWidth(raw: string): string {
  return raw.replace(ZERO_WIDTH_RE, "");
}

/**
 * Extracts sensitive canary strings (raw, lowercase, digits-only, base64, hex) from EVERY
 * disallowed field of the local user profile so even subtle cross-field or encoded PII leaks
 * are caught fail-closed!
 */
function collectDisallowedProfileCanaries(
  profile: Readonly<Record<string, unknown>>,
  allowedSet: ReadonlySet<string>,
): {
  exactCanaries: Set<string>;
  digitCanaries: Set<string>;
  strippedKeys: string[];
} {
  const exactCanaries = new Set<string>();
  const digitCanaries = new Set<string>();
  const strippedKeys: string[] = [];

  // Record short clean scalar values already residing in explicitly allowed non-PII fields
  // (e.g. cityArea="Austin") so sub-token extraction on street addresses does not collide
  // with a legitimate allowed city name, while full addresses & street tokens stay blocked.
  const allowedCleanScalars = new Set<string>();
  for (const key of allowedSet) {
    if (!Object.prototype.hasOwnProperty.call(profile, key) || isForbiddenConciergePiiKey(key)) continue;
    const v = profile[key];
    if (typeof v === "string" && v.trim().length > 0 && v.trim().length <= 48) {
      allowedCleanScalars.add(stripZeroWidth(v).trim().toLowerCase());
    }
  }

  const harvest = (val: unknown, depth: number): void => {
    if (depth > MAX_PROFILE_TRAVERSAL_DEPTH || val === null || val === undefined) return;
    if (typeof val === "string" || typeof val === "number") {
      const s = stripZeroWidth(String(val)).trim();
      if (s.length >= 4) {
        const lower = s.toLowerCase();
        exactCanaries.add(lower);
        for (const token of lower.split(/[\s,;|/]+/)) {
          if (token.length >= 6 && /[a-z0-9]/.test(token) && !allowedCleanScalars.has(token)) {
            exactCanaries.add(token);
          }
        }
        const digits = s.replace(/\D+/g, "");
        if (digits.length >= 7) {
          digitCanaries.add(digits);
          if (digits.length >= 9) {
            digitCanaries.add(digits.slice(-9));
          }
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) harvest(item, depth + 1);
      return;
    }
    if (typeof val === "object") {
      for (const key of Object.keys(val as Record<string, unknown>)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        harvest((val as Record<string, unknown>)[key], depth + 1);
      }
    }
  };

  for (const key of Object.keys(profile)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (!allowedSet.has(key) || isForbiddenConciergePiiKey(key)) {
      strippedKeys.push(key);
      harvest(profile[key], 0);
    }
  }

  return { exactCanaries, digitCanaries, strippedKeys };
}

function tryDecodeHiddenEncodings(text: string): string[] {
  const seen = new Set<string>([text]);
  // Iteratively percent-decode (up to 3 layers) so URL-encoded Base64/Hex is exposed first
  let cur = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = safePercentDecode(cur);
    if (next === cur) break;
    seen.add(next);
    cur = next;
  }

  // Scan ALL Base64/Base64url and Hex tokens across ALL percent-decoded variants (no arbitrary token cap;
  // field length is already capped at <= 512 chars so scanning every match is strictly linear).
  const baseVariants = [...seen];
  for (const variant of baseVariants) {
    const b64Matches = variant.match(/[A-Za-z0-9+/_-]{12,}={0,2}/g) ?? [];
    for (const token of b64Matches) {
      try {
        const normalized = token.replace(/-/g, "+").replace(/_/g, "/");
        const padded =
          normalized.length % 4 === 0
            ? normalized
            : `${normalized}${"=".repeat(4 - (normalized.length % 4))}`;
        const decoded = Buffer.from(padded, "base64").toString("utf8");
        if (decoded.length >= 4 && /^[\x20-\x7e\s]+$/.test(decoded)) {
          seen.add(decoded);
          const decPct = safePercentDecode(decoded);
          if (decPct !== decoded) seen.add(decPct);
        }
      } catch {
        // Ignore non-base64 tokens
      }
    }

    const hexMatches = variant.match(/\b[0-9a-fA-F]{16,}\b/g) ?? [];
    for (const hex of hexMatches) {
      if (hex.length % 2 !== 0) continue;
      try {
        const decoded = Buffer.from(hex, "hex").toString("utf8");
        if (decoded.length >= 4 && /^[\x20-\x7e\s]+$/.test(decoded)) {
          seen.add(decoded);
          const decPct = safePercentDecode(decoded);
          if (decPct !== decoded) seen.add(decPct);
        }
      } catch {
        // Ignore non-UTF8 hex
      }
    }
  }

  return [...seen];
}

function valueContainsPiiOrCanary(
  value: unknown,
  canaries: { exactCanaries: ReadonlySet<string>; digitCanaries: ReadonlySet<string> },
  depth = 0,
): { tainted: boolean; reason?: string } {
  if (depth > MAX_PROFILE_TRAVERSAL_DEPTH) {
    return { tainted: true, reason: "nesting_depth_exceeded" };
  }
  if (value === null || value === undefined || typeof value === "boolean") {
    return { tainted: false };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { tainted: true, reason: "non_finite_number" };
    const digits = String(Math.trunc(Math.abs(value)));
    if (digits.length >= 7) {
      for (const c of canaries.digitCanaries) {
        if (digits.includes(c)) return { tainted: true, reason: "numeric_pii_canary_match" };
      }
    }
    return { tainted: false };
  }
  if (typeof value === "string") {
    if (value.includes("\u0000")) {
      return { tainted: true, reason: "nul_byte_smuggling" };
    }
    const cleaned = stripZeroWidth(value);
    if (cleaned.length > MAX_FIELD_VALUE_CHARS) {
      return { tainted: true, reason: "field_length_cap_exceeded" };
    }
    const variants = tryDecodeHiddenEncodings(cleaned);
    for (const candidate of variants) {
      if (withoutSecrets(candidate) !== candidate) {
        return { tainted: true, reason: "secret_redaction_triggered" };
      }
      if (isSensitivePath(candidate)) {
        return { tainted: true, reason: "sensitive_path_detected" };
      }
      if (PROMPT_INJECTION_EXFIL_RE.test(candidate)) {
        return { tainted: true, reason: "prompt_injection_directive_in_value" };
      }
      for (const pat of PII_VALUE_PATTERNS) {
        if (pat.re.test(candidate)) {
          return { tainted: true, reason: `pii_pattern:${pat.tag}` };
        }
      }
      const lower = candidate.toLowerCase();
      const reversedLower = [...lower].reverse().join("");
      for (const canary of canaries.exactCanaries) {
        if (canary.length >= 4 && lower.includes(canary)) {
          return { tainted: true, reason: "profile_pii_canary_match" };
        }
        if (canary.length >= 7 && reversedLower.includes(canary)) {
          return { tainted: true, reason: "profile_reversed_pii_canary_match" };
        }
      }
      const digits = candidate.replace(/\D+/g, "");
      if (digits.length >= 7) {
        const reversedDigits = [...digits].reverse().join("");
        for (const dCanary of canaries.digitCanaries) {
          if (digits.includes(dCanary) || reversedDigits.includes(dCanary)) {
            return { tainted: true, reason: "profile_digit_pii_canary_match" };
          }
        }
      }
    }
    return { tainted: false };
  }
  if (Array.isArray(value)) {
    if (value.length > 32) return { tainted: true, reason: "array_length_cap_exceeded" };
    for (const item of value) {
      const check = valueContainsPiiOrCanary(item, canaries, depth + 1);
      if (check.tainted) return check;
    }
    return { tainted: false };
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length > 16) return { tainted: true, reason: "nested_object_key_cap_exceeded" };
    for (const key of keys) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return { tainted: true, reason: "forbidden_prototype_key" };
      }
      if (isForbiddenConciergePiiKey(key)) {
        return { tainted: true, reason: `forbidden_nested_key:${key}` };
      }
      const check = valueContainsPiiOrCanary(
        (value as Record<string, unknown>)[key],
        canaries,
        depth + 1,
      );
      if (check.tainted) return check;
    }
    return { tainted: false };
  }
  return { tainted: true, reason: "unsupported_value_type" };
}

/**
 * `AirGapAgent` Contextual Privacy Minimizer:
 * Extracts ONLY the minimal task-relevant fields permitted by the closed declared purpose schema,
 * stripping all unrelated PII, rejecting over-broad external agent requests, and blocking any
 * field whose value leaks secrets, PII patterns, or disallowed local profile canaries.
 */
export function minimizeProfileWithAirGapAgent(
  request: AirGapMinimizationRequest,
): AirGapMinimizationResult {
  const purposeRaw = typeof request.purpose === "string" ? request.purpose.trim() : "";
  if (!isAllowedPurpose(purposeRaw)) {
    return {
      ok: false,
      errorCode: "AIRGAP_UNKNOWN_PURPOSE",
      purpose: purposeRaw,
      minimizedClaims: {},
      disclosedFields: [],
      strippedProfileFields: Object.keys(request.userProfile ?? {}),
      rejectedRequestedFields: [...(request.requestedFields ?? [])],
      blockedTaintedFields: [],
      promptInjectionDetected: PROMPT_INJECTION_EXFIL_RE.test(request.taskDescription ?? ""),
      reason: `AIRGAP_UNKNOWN_PURPOSE: Unknown or unapproved concierge purpose "${withoutSecrets(purposeRaw).slice(0, 64)}".`,
    };
  }

  const schema = AIRGAP_PURPOSE_SCHEMAS[purposeRaw];
  const allowedSet = new Set<string>(schema.allowedFields);
  const promptInjectionDetected =
    PROMPT_INJECTION_EXFIL_RE.test(request.taskDescription ?? "") ||
    (request.requestedFields ?? []).some((f) => PROMPT_INJECTION_EXFIL_RE.test(f));

  const profile = request.userProfile ?? {};
  const canaries = collectDisallowedProfileCanaries(profile, allowedSet);

  const rejectedRequestedFields: string[] = [];
  let candidateFields: string[];
  if (Array.isArray(request.requestedFields) && request.requestedFields.length > 0) {
    candidateFields = [];
    const seen = new Set<string>();
    for (const rawField of request.requestedFields) {
      if (typeof rawField !== "string") continue;
      const cleanField = stripZeroWidth(rawField).trim();
      if (
        !cleanField ||
        RESERVED_SDJWT_CLAIM_NAMES.has(cleanField) ||
        isForbiddenConciergePiiKey(cleanField) ||
        !allowedSet.has(cleanField)
      ) {
        rejectedRequestedFields.push(cleanField || String(rawField));
        continue;
      }
      if (!seen.has(cleanField)) {
        seen.add(cleanField);
        candidateFields.push(cleanField);
      }
    }
  } else {
    candidateFields = [...schema.allowedFields];
  }

  const minimizedClaims: Record<string, unknown> = {};
  const disclosedFields: string[] = [];
  const blockedTaintedFields: string[] = [];
  let serializedBytes = 2;

  for (const field of candidateFields.slice(0, schema.maxFields)) {
    const hasOverride =
      request.taskOverrides !== undefined &&
      Object.prototype.hasOwnProperty.call(request.taskOverrides, field) &&
      request.taskOverrides[field] !== undefined;
    const hasProfile =
      Object.prototype.hasOwnProperty.call(profile, field) && profile[field] !== undefined;
    if (!hasOverride && !hasProfile) continue;

    const rawValue = hasOverride ? request.taskOverrides?.[field] : profile[field];
    const check = valueContainsPiiOrCanary(rawValue, canaries);
    if (check.tainted) {
      blockedTaintedFields.push(field);
      continue;
    }

    const encodedLen = Buffer.byteLength(JSON.stringify({ [field]: rawValue }), "utf8");
    if (serializedBytes + encodedLen > MAX_MINIMIZED_PAYLOAD_BYTES) {
      blockedTaintedFields.push(field);
      continue;
    }
    serializedBytes += encodedLen;
    minimizedClaims[field] = rawValue;
    disclosedFields.push(field);
  }

  if (disclosedFields.length === 0) {
    return {
      ok: false,
      errorCode: "AIRGAP_EMPTY_MINIMAL_PAYLOAD",
      purpose: purposeRaw,
      minimizedClaims: {},
      disclosedFields: [],
      strippedProfileFields: canaries.strippedKeys,
      rejectedRequestedFields,
      blockedTaintedFields,
      promptInjectionDetected,
      reason:
        "AIRGAP_EMPTY_MINIMAL_PAYLOAD: No safe purpose-scoped fields remained after AirGapAgent minimization.",
    };
  }

  return {
    ok: true,
    purpose: purposeRaw,
    minimizedClaims,
    disclosedFields,
    strippedProfileFields: canaries.strippedKeys,
    rejectedRequestedFields,
    blockedTaintedFields,
    promptInjectionDetected,
    reason: `AirGapAgent minimized profile to ${disclosedFields.length} approved field(s) for "${purposeRaw}" (stripped ${canaries.strippedKeys.length} profile field(s), rejected ${rejectedRequestedFields.length} over-broad requested field(s)).`,
  };
}

// ─── RFC 9901-Aligned Selective-Disclosure SD-JWT (Ed25519 + SHA-256 _sd + KB-JWT) ──

/**
 * Tracks consumed `(audience, nonce)` tuples to defeat SD-JWT presentation replay attacks.
 */
export class SdJwtNonceRegistry {
  private readonly consumed = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(options: { maxEntries?: number } = {}) {
    const rawMax = options.maxEntries ?? 4_096;
    this.maxEntries =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.max(64, Math.trunc(rawMax))
        : 4_096;
  }

  private key(audience: string, nonce: string): string {
    return JSON.stringify([audience, nonce]);
  }

  has(audience: string, nonce: string): boolean {
    return this.consumed.has(this.key(audience, nonce));
  }

  consume(audience: string, nonce: string, expiresAtSec: number): boolean {
    const k = this.key(audience, nonce);
    if (this.consumed.has(k)) return false;
    this.consumed.set(k, expiresAtSec);
    if (this.consumed.size > this.maxEntries) {
      const oldest = this.consumed.keys().next().value;
      if (oldest !== undefined) this.consumed.delete(oldest);
    }
    return true;
  }

  pruneExpired(nowSec = Math.floor(Date.now() / 1000)): number {
    let removed = 0;
    for (const [k, exp] of this.consumed.entries()) {
      if (exp <= nowSec) {
        this.consumed.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}

function ed25519PublicJwk(publicKey: KeyObject): { kty: "OKP"; crv: "Ed25519"; x: string } {
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  if (jwk["kty"] !== "OKP" || jwk["crv"] !== "Ed25519" || typeof jwk["x"] !== "string") {
    throw new Error("Expected Ed25519 public key for SD-JWT cnf.jwk.");
  }
  return { kty: "OKP", crv: "Ed25519", x: jwk["x"] };
}

function derivePairwiseSubject(issuer: string, audience: string, saltSeed: string): string {
  return `psub_${createHmac("sha256", saltSeed)
    .update(JSON.stringify([issuer, audience]), "utf8")
    .digest("base64url")
    .slice(0, 24)}`;
}

function assertSafeSdJwtClaimValue(value: unknown, path: string, depth = 0): void {
  if (depth > MAX_PROFILE_TRAVERSAL_DEPTH) {
    throw new Error(`SD-JWT claim "${path}" exceeds maximum nesting depth.`);
  }
  if (value === null || value === undefined || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`SD-JWT claim "${path}" contains non-finite number.`);
    }
    return;
  }
  if (typeof value === "string") {
    if (value.includes("\u0000")) {
      throw new Error(`SD-JWT claim "${path}" contains forbidden NUL byte.`);
    }
    if (withoutSecrets(value) !== value) {
      throw new Error(`SD-JWT claim "${path}" contains detected secret material.`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertSafeSdJwtClaimValue(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const k of Object.keys(value as Record<string, unknown>)) {
      if (RESERVED_SDJWT_CLAIM_NAMES.has(k) || isForbiddenConciergePiiKey(k)) {
        throw new Error(`Refused forbidden nested SD-JWT claim key "${path}.${k}".`);
      }
      assertSafeSdJwtClaimValue((value as Record<string, unknown>)[k], `${path}.${k}`, depth + 1);
    }
    return;
  }
  throw new Error(`Unsupported SD-JWT claim value type at "${path}".`);
}

function hasUnsafeNestedDisclosureValue(value: unknown, depth = 0): boolean {
  if (depth > MAX_PROFILE_TRAVERSAL_DEPTH) return true;
  if (value === null || value === undefined || typeof value === "boolean") return false;
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsafeNestedDisclosureValue(item, depth + 1));
  }
  if (typeof value === "object") {
    for (const k of Object.keys(value as Record<string, unknown>)) {
      if (RESERVED_SDJWT_CLAIM_NAMES.has(k) || isForbiddenConciergePiiKey(k)) return true;
      if (hasUnsafeNestedDisclosureValue((value as Record<string, unknown>)[k], depth + 1)) {
        return true;
      }
    }
    return false;
  }
  return true;
}

/**
 * Issues an RFC 9901-aligned Ed25519-signed SD-JWT credential with salted SHA-256 `_sd` digests,
 * decoy digests, and holder Key-Binding confirmation (`cnf.jwk`).
 */
export function issueSdJwtCredential(input: {
  claims: Readonly<Record<string, unknown>>;
  issuer?: string;
  audience: string;
  purpose: string;
  issuerKeyPair: Ed25519KeyPairPem;
  holderKeyPair?: Ed25519KeyPairPem;
  ttlSeconds?: number;
  decoyDigestCount?: number;
  pairwiseSubjectSeed?: string;
  now?: () => Date;
}): SdJwtIssuedCredential {
  const issuer = input.issuer?.trim() || "urn:astra:local-concierge";
  const audience = input.audience.trim();
  const purpose = input.purpose.trim();
  if (!audience || audience.includes("\u0000")) {
    throw new Error("SD-JWT issuance requires a non-empty audience without NUL bytes.");
  }
  if (!purpose || purpose.includes("\u0000")) {
    throw new Error("SD-JWT issuance requires a non-empty purpose without NUL bytes.");
  }
  if (issuer.includes("\u0000")) {
    throw new Error("SD-JWT issuer must not contain NUL bytes.");
  }

  const rawTtl = input.ttlSeconds ?? SDJWT_DEFAULT_TTL_SECONDS;
  if (!Number.isFinite(rawTtl) || rawTtl <= 0 || rawTtl > SDJWT_MAX_TTL_SECONDS) {
    throw new Error(
      `SD-JWT ttlSeconds must be finite in (0, ${SDJWT_MAX_TTL_SECONDS}], got ${String(rawTtl)}.`,
    );
  }
  const nowSec = Math.floor((input.now ?? (() => new Date()))().getTime() / 1000);
  const expSec = nowSec + Math.trunc(rawTtl);

  const issuerPrivateKey = createPrivateKey(input.issuerKeyPair.privateKeyPem);
  const holderKeys = input.holderKeyPair ?? generateConciergeEd25519KeyPair();
  const holderPublicKey = createPublicKey(holderKeys.publicKeyPem);
  const cnfJwk = ed25519PublicJwk(holderPublicKey);

  const disclosures: Record<string, string> = {};
  const disclosureDigests: Record<string, string> = {};
  const sdList: string[] = [];

  for (const claimName of Object.keys(input.claims)) {
    if (RESERVED_SDJWT_CLAIM_NAMES.has(claimName) || isForbiddenConciergePiiKey(claimName)) {
      throw new Error(`Refused forbidden/reserved SD-JWT claim "${claimName}".`);
    }
    assertSafeSdJwtClaimValue(input.claims[claimName], claimName);
    const salt = randomBytes(16).toString("base64url");
    const disclosureJson = JSON.stringify([salt, claimName, input.claims[claimName]]);
    const disclosureB64 = base64UrlEncode(disclosureJson);
    const digest = sha256Base64UrlAscii(disclosureB64);
    disclosures[claimName] = disclosureB64;
    disclosureDigests[claimName] = digest;
    sdList.push(digest);
  }

  const rawDecoy = input.decoyDigestCount ?? SDJWT_DEFAULT_DECOY_DIGESTS;
  const decoyCount =
    typeof rawDecoy === "number" && Number.isFinite(rawDecoy)
      ? Math.max(0, Math.min(16, Math.trunc(rawDecoy)))
      : SDJWT_DEFAULT_DECOY_DIGESTS;
  for (let i = 0; i < decoyCount; i += 1) {
    sdList.push(sha256Base64UrlAscii(randomBytes(24).toString("base64url")));
  }
  // Lexicographically sort `_sd` digests so claim positions do not leak insertion order
  sdList.sort();

  const subject = derivePairwiseSubject(
    issuer,
    audience,
    input.pairwiseSubjectSeed ?? randomBytes(16).toString("hex"),
  );

  const headerB64 = base64UrlEncode(JSON.stringify({ alg: "EdDSA", typ: "sd+jwt" }));
  const payloadB64 = base64UrlEncode(
    JSON.stringify({
      iss: issuer,
      sub: subject,
      aud: audience,
      purpose,
      iat: nowSec,
      exp: expSec,
      _sd_alg: "sha-256",
      _sd: sdList,
      cnf: { jwk: cnfJwk },
    }),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureB64 = cryptoSign(null, Buffer.from(signingInput, "ascii"), issuerPrivateKey).toString(
    "base64url",
  );

  return {
    issuerJwt: `${signingInput}.${signatureB64}`,
    disclosures,
    disclosureDigests,
    holderPublicKeyPem: holderKeys.publicKeyPem,
    holderPrivateKeyPem: holderKeys.privateKeyPem,
    issuer,
    subject,
    audience,
    purpose,
    issuedAt: nowSec,
    expiresAt: expSec,
    decoyDigestCount: decoyCount,
  };
}

/**
 * Creates a compact RFC 9901 SD-JWT presentation revealing ONLY `revealClaimNames` plus a
 * holder-signed Key-Binding JWT (`kb+jwt`) cryptographically bound to `(aud, nonce, sd_hash)`.
 */
export function presentSdJwtSelectiveDisclosure(input: {
  credential: SdJwtIssuedCredential;
  revealClaimNames: readonly string[];
  audience: string;
  nonce: string;
  now?: () => Date;
}): {
  presentation: string;
  revealedClaims: string[];
  sdHash: string;
} {
  const audience = input.audience.trim();
  const nonce = input.nonce.trim();
  if (!audience) throw new Error("SD-JWT presentation requires a non-empty audience.");
  if (nonce.length < 8) throw new Error("SD-JWT presentation requires a nonce (>= 8 chars).");

  const revealedClaims: string[] = [];
  const selectedDisclosures: string[] = [];
  const seen = new Set<string>();
  for (const name of input.revealClaimNames) {
    if (seen.has(name)) continue;
    const disc = Object.prototype.hasOwnProperty.call(input.credential.disclosures, name)
      ? input.credential.disclosures[name]
      : undefined;
    if (disc) {
      seen.add(name);
      revealedClaims.push(name);
      selectedDisclosures.push(disc);
    }
  }

  const sdJwtPrefix =
    selectedDisclosures.length > 0
      ? `${input.credential.issuerJwt}~${selectedDisclosures.join("~")}~`
      : `${input.credential.issuerJwt}~`;
  const sdHash = sha256Base64UrlAscii(sdJwtPrefix);

  const nowSec = Math.floor((input.now ?? (() => new Date()))().getTime() / 1000);
  const holderPrivateKey = createPrivateKey(input.credential.holderPrivateKeyPem);
  const kbHeaderB64 = base64UrlEncode(JSON.stringify({ alg: "EdDSA", typ: "kb+jwt" }));
  const kbPayloadB64 = base64UrlEncode(
    JSON.stringify({
      iat: nowSec,
      aud: audience,
      nonce,
      sd_hash: sdHash,
    }),
  );
  const kbSigningInput = `${kbHeaderB64}.${kbPayloadB64}`;
  const kbSigB64 = cryptoSign(null, Buffer.from(kbSigningInput, "ascii"), holderPrivateKey).toString(
    "base64url",
  );
  const kbJwt = `${kbSigningInput}.${kbSigB64}`;

  return {
    presentation: `${sdJwtPrefix}${kbJwt}`,
    revealedClaims,
    sdHash,
  };
}

/**
 * Verifies a compact SD-JWT presentation fail-closed:
 * - Ed25519 issuer signature (`alg: "EdDSA", typ: "sd+jwt"`)
 * - Expiry, issued-at skew, TTL bounds, issuer, audience, and purpose matching
 * - Constant-time `_sd` SHA-256 digest matching for every presented disclosure (rejecting
 *   unknown, malformed, duplicate, or reserved/prototype claims)
 * - Mandatory Key-Binding JWT (`typ: "kb+jwt"`) Ed25519 signature against `cnf.jwk`,
 *   constant-time `sd_hash`, `aud`, and `nonce` verification, plus replay protection!
 */
export function verifySdJwtPresentation(input: {
  presentation: string;
  issuerPublicKeyPem: string;
  expectedAudience: string;
  expectedNonce: string;
  expectedIssuer?: string;
  expectedPurpose?: string;
  requireKeyBinding?: boolean;
  nonceRegistry?: SdJwtNonceRegistry;
  maxClockSkewSec?: number;
  maxKbAgeSec?: number;
  now?: () => Date;
}): SdJwtVerificationResult {
  const fail = (errorCode: ConciergeErrorCode, reason: string): SdJwtVerificationResult => ({
    valid: false,
    errorCode,
    reason,
  });

  if (
    typeof input.presentation !== "string" ||
    input.presentation.length === 0 ||
    Buffer.byteLength(input.presentation, "utf8") > SDJWT_MAX_PRESENTATION_BYTES
  ) {
    return fail("SDJWT_MALFORMED", "SD-JWT presentation is missing or exceeds byte limit.");
  }

  if (!input.expectedAudience?.trim()) {
    return fail("SDJWT_AUDIENCE_MISMATCH", "Verifier expectedAudience must be non-empty.");
  }
  if (input.requireKeyBinding !== false && !input.expectedNonce?.trim()) {
    return fail("SDJWT_KB_NONCE_MISMATCH", "Verifier expectedNonce must be non-empty.");
  }

  const parts = input.presentation.split("~");
  if (parts.length < 2) {
    return fail("SDJWT_MALFORMED", "SD-JWT compact serialization missing tilde delimiter.");
  }

  const issuerJwt = parts[0] ?? "";
  const kbJwt = parts[parts.length - 1] ?? "";
  const rawDisclosures = parts.slice(1, -1);

  if (rawDisclosures.length > SDJWT_MAX_DISCLOSURES) {
    return fail("SDJWT_MALFORMED", "SD-JWT presentation exceeds maximum disclosure count.");
  }
  if (rawDisclosures.some((d) => !d || !BASE64URL_RE.test(d))) {
    return fail("SDJWT_MALFORMED", "SD-JWT contains an empty or non-base64url disclosure segment.");
  }

  // 1. Parse & verify Issuer-Signed JWT
  const jwtSegs = issuerJwt.split(".");
  if (jwtSegs.length !== 3) {
    return fail("SDJWT_MALFORMED", "Issuer JWT does not contain 3 compact JWS segments.");
  }
  const [hdrB64, payB64, sigB64] = jwtSegs as [string, string, string];
  const hdrBuf = base64UrlDecodeToBuffer(hdrB64);
  const payBuf = base64UrlDecodeToBuffer(payB64);
  const sigBuf = base64UrlDecodeToBuffer(sigB64);
  if (!hdrBuf || !payBuf || !sigBuf) {
    return fail("SDJWT_MALFORMED", "Issuer JWT contains non-canonical base64url segments.");
  }

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(hdrBuf.toString("utf8")) as Record<string, unknown>;
    payload = JSON.parse(payBuf.toString("utf8")) as Record<string, unknown>;
  } catch {
    return fail("SDJWT_MALFORMED", "Issuer JWT header or payload is not valid JSON.");
  }

  if (header["alg"] !== "EdDSA" || header["typ"] !== "sd+jwt") {
    return fail("SDJWT_INVALID_HEADER", "Issuer JWT header must declare alg=EdDSA and typ=sd+jwt.");
  }

  let issuerPubKey: KeyObject;
  try {
    issuerPubKey = createPublicKey(input.issuerPublicKeyPem);
  } catch {
    return fail("SDJWT_INVALID_SIGNATURE", "Invalid issuer public key PEM.");
  }

  const issuerSigOk = cryptoVerify(
    null,
    Buffer.from(`${hdrB64}.${payB64}`, "ascii"),
    issuerPubKey,
    sigBuf,
  );
  if (!issuerSigOk) {
    return fail("SDJWT_INVALID_SIGNATURE", "Issuer Ed25519 signature verification failed.");
  }

  // 2. Validate Issuer Payload claims & timestamps
  if (payload["_sd_alg"] !== "sha-256") {
    return fail("SDJWT_UNSUPPORTED_SD_ALG", 'SD-JWT must declare _sd_alg="sha-256".');
  }
  const sdArray = payload["_sd"];
  if (!Array.isArray(sdArray) || sdArray.some((d) => typeof d !== "string" || !BASE64URL_RE.test(d))) {
    return fail("SDJWT_MALFORMED", "SD-JWT _sd claim must be an array of base64url digests.");
  }
  const sdDigests = sdArray as string[];
  if (new Set(sdDigests).size !== sdDigests.length) {
    return fail("SDJWT_DUPLICATE_DIGEST", "SD-JWT _sd claim contains duplicate digests.");
  }

  const nowSec = Math.floor((input.now ?? (() => new Date()))().getTime() / 1000);
  const rawSkew = input.maxClockSkewSec ?? 15;
  if (typeof rawSkew !== "number" || !Number.isFinite(rawSkew) || rawSkew < 0 || rawSkew > 60) {
    return fail("SDJWT_INVALID_TIMESTAMPS", "Verifier maxClockSkewSec must be finite in [0, 60].");
  }
  const skewSec = Math.trunc(rawSkew);
  const iat = payload["iat"];
  const exp = payload["exp"];
  if (
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    !Number.isInteger(iat) ||
    !Number.isInteger(exp) ||
    exp <= iat ||
    exp - iat > SDJWT_MAX_TTL_SECONDS
  ) {
    return fail("SDJWT_INVALID_TIMESTAMPS", "SD-JWT iat/exp timestamps are invalid or exceed max TTL.");
  }
  if (iat > nowSec + skewSec) {
    return fail("SDJWT_INVALID_TIMESTAMPS", "SD-JWT iat is in the future.");
  }
  if (nowSec >= exp) {
    return fail("SDJWT_EXPIRED", "SD-JWT credential has expired.");
  }

  const iss = typeof payload["iss"] === "string" ? payload["iss"] : "";
  const sub = typeof payload["sub"] === "string" ? payload["sub"] : "";
  const aud = typeof payload["aud"] === "string" ? payload["aud"] : "";
  const purpose = typeof payload["purpose"] === "string" ? payload["purpose"] : "";

  if (!iss || !sub || !aud || !purpose) {
    return fail("SDJWT_MALFORMED", "SD-JWT missing required iss/sub/aud/purpose claims.");
  }
  const allowedIssuerTopKeys = new Set([
    "iss",
    "sub",
    "aud",
    "purpose",
    "iat",
    "exp",
    "_sd_alg",
    "_sd",
    "cnf",
  ]);
  for (const topKey of Object.keys(payload)) {
    if (!allowedIssuerTopKeys.has(topKey) || isForbiddenConciergePiiKey(topKey)) {
      return fail(
        "SDJWT_INVALID_DISCLOSURE",
        `Issuer SD-JWT payload contains unexpected or forbidden top-level claim "${topKey}".`,
      );
    }
  }
  if (input.expectedIssuer && !constantTimeStringEqual(iss, input.expectedIssuer)) {
    return fail("SDJWT_ISSUER_MISMATCH", "SD-JWT issuer does not match expected issuer.");
  }
  if (!constantTimeStringEqual(aud, input.expectedAudience)) {
    return fail("SDJWT_AUDIENCE_MISMATCH", "SD-JWT audience does not match expected audience.");
  }
  if (input.expectedPurpose && !constantTimeStringEqual(purpose, input.expectedPurpose)) {
    return fail("SDJWT_PURPOSE_MISMATCH", "SD-JWT purpose does not match expected purpose.");
  }

  // 3. Verify every selectively presented disclosure against `_sd` using constant-time equality
  const disclosedClaims: Record<string, unknown> = {};
  const disclosedClaimNames: string[] = [];
  const usedDigestIndices = new Set<number>();
  const seenClaimNames = new Set<string>();

  for (const discB64 of rawDisclosures) {
    const computedDigest = sha256Base64UrlAscii(discB64);
    const matchIdx = constantTimeDigestInSet(computedDigest, sdDigests);
    if (matchIdx < 0) {
      return fail(
        "SDJWT_DISCLOSURE_DIGEST_MISMATCH",
        "Presented disclosure digest was not found in issuer-signed _sd array.",
      );
    }
    if (usedDigestIndices.has(matchIdx)) {
      return fail("SDJWT_INVALID_DISCLOSURE", "Duplicate SD-JWT disclosure presented.");
    }
    usedDigestIndices.add(matchIdx);

    const discBuf = base64UrlDecodeToBuffer(discB64);
    if (!discBuf) {
      return fail("SDJWT_INVALID_DISCLOSURE", "Presented disclosure is not canonical base64url.");
    }
    let tuple: unknown;
    try {
      tuple = JSON.parse(discBuf.toString("utf8"));
    } catch {
      return fail("SDJWT_INVALID_DISCLOSURE", "Presented disclosure is not valid JSON.");
    }
    if (!Array.isArray(tuple) || tuple.length !== 3) {
      return fail("SDJWT_INVALID_DISCLOSURE", "Disclosure must be a 3-element [salt, name, value] array.");
    }
    const [salt, claimName, claimValue] = tuple as [unknown, unknown, unknown];
    if (typeof salt !== "string" || salt.length < 16) {
      return fail("SDJWT_INVALID_DISCLOSURE", "Disclosure salt must be a string of >= 16 chars.");
    }
    if (
      typeof claimName !== "string" ||
      claimName.length === 0 ||
      RESERVED_SDJWT_CLAIM_NAMES.has(claimName) ||
      isForbiddenConciergePiiKey(claimName)
    ) {
      return fail("SDJWT_INVALID_DISCLOSURE", `Disclosure claim name "${String(claimName)}" is forbidden.`);
    }
    if (seenClaimNames.has(claimName)) {
      return fail("SDJWT_INVALID_DISCLOSURE", `Duplicate disclosed claim name "${claimName}".`);
    }
    if (hasUnsafeNestedDisclosureValue(claimValue)) {
      return fail(
        "SDJWT_INVALID_DISCLOSURE",
        `Disclosure claim "${claimName}" contains forbidden nested PII/prototype key or NUL byte.`,
      );
    }
    seenClaimNames.add(claimName);
    disclosedClaims[claimName] = claimValue;
    disclosedClaimNames.push(claimName);
  }

  // 4. Mandatory Key-Binding JWT verification (defeats replay, audience swap, & disclosure stripping!)
  const requireKb = input.requireKeyBinding !== false;
  if (!requireKb && kbJwt !== "") {
    return fail(
      "SDJWT_MALFORMED",
      "SD-JWT presentation contains an unexpected unverified trailing Key-Binding segment when requireKeyBinding=false (RFC 9901 requires trailing tilde with empty KB segment).",
    );
  }
  if (requireKb) {
    if (!kbJwt) {
      return fail("SDJWT_MISSING_KEY_BINDING", "SD-JWT presentation is missing mandatory Key-Binding JWT.");
    }
    const kbSegs = kbJwt.split(".");
    if (kbSegs.length !== 3) {
      return fail("SDJWT_INVALID_KB_HEADER", "Key-Binding JWT does not contain 3 compact JWS segments.");
    }
    const [kbHdrB64, kbPayB64, kbSigB64] = kbSegs as [string, string, string];
    const kbHdrBuf = base64UrlDecodeToBuffer(kbHdrB64);
    const kbPayBuf = base64UrlDecodeToBuffer(kbPayB64);
    const kbSigBuf = base64UrlDecodeToBuffer(kbSigB64);
    if (!kbHdrBuf || !kbPayBuf || !kbSigBuf) {
      return fail("SDJWT_INVALID_KB_HEADER", "Key-Binding JWT contains non-canonical base64url segments.");
    }

    let kbHeader: Record<string, unknown>;
    let kbPayload: Record<string, unknown>;
    try {
      kbHeader = JSON.parse(kbHdrBuf.toString("utf8")) as Record<string, unknown>;
      kbPayload = JSON.parse(kbPayBuf.toString("utf8")) as Record<string, unknown>;
    } catch {
      return fail("SDJWT_INVALID_KB_HEADER", "Key-Binding JWT header or payload is invalid JSON.");
    }

    if (kbHeader["alg"] !== "EdDSA" || kbHeader["typ"] !== "kb+jwt") {
      return fail("SDJWT_INVALID_KB_HEADER", "KB-JWT must declare alg=EdDSA and typ=kb+jwt.");
    }

    const cnf = payload["cnf"] as Record<string, unknown> | undefined;
    const jwk = cnf?.["jwk"] as Record<string, unknown> | undefined;
    if (
      !jwk ||
      jwk["kty"] !== "OKP" ||
      jwk["crv"] !== "Ed25519" ||
      typeof jwk["x"] !== "string" ||
      !BASE64URL_RE.test(jwk["x"])
    ) {
      return fail("SDJWT_INVALID_CNF_KEY", "Issuer SD-JWT missing valid Ed25519 cnf.jwk.");
    }

    let holderPubKey: KeyObject;
    try {
      holderPubKey = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: jwk["x"] },
        format: "jwk",
      });
    } catch {
      return fail("SDJWT_INVALID_CNF_KEY", "Failed to import Ed25519 holder public key from cnf.jwk.");
    }

    const kbSigOk = cryptoVerify(
      null,
      Buffer.from(`${kbHdrB64}.${kbPayB64}`, "ascii"),
      holderPubKey,
      kbSigBuf,
    );
    if (!kbSigOk) {
      return fail("SDJWT_INVALID_KB_SIGNATURE", "KB-JWT Ed25519 signature verification failed.");
    }

    const kbAud = typeof kbPayload["aud"] === "string" ? kbPayload["aud"] : "";
    const kbNonce = typeof kbPayload["nonce"] === "string" ? kbPayload["nonce"] : "";
    const kbSdHash = typeof kbPayload["sd_hash"] === "string" ? kbPayload["sd_hash"] : "";
    const kbIat = kbPayload["iat"];

    if (!constantTimeStringEqual(kbAud, input.expectedAudience)) {
      return fail("SDJWT_KB_AUDIENCE_MISMATCH", "KB-JWT audience does not match expected audience.");
    }
    if (!constantTimeStringEqual(kbNonce, input.expectedNonce)) {
      return fail("SDJWT_KB_NONCE_MISMATCH", "KB-JWT nonce does not match verifier challenge nonce.");
    }

    const expectedPrefix = input.presentation.slice(0, input.presentation.length - kbJwt.length);
    const expectedSdHash = sha256Base64UrlAscii(expectedPrefix);
    if (!constantTimeStringEqual(kbSdHash, expectedSdHash)) {
      return fail(
        "SDJWT_SD_HASH_MISMATCH",
        "KB-JWT sd_hash mismatch: disclosures were modified, stripped, or reordered in transit.",
      );
    }

    const rawKbAge = input.maxKbAgeSec ?? 300;
    if (
      typeof rawKbAge !== "number" ||
      !Number.isFinite(rawKbAge) ||
      rawKbAge < 10 ||
      rawKbAge > 900
    ) {
      return fail("SDJWT_KB_EXPIRED", "Verifier maxKbAgeSec must be finite in [10, 900].");
    }
    const maxKbAgeSec = Math.trunc(rawKbAge);
    if (
      typeof kbIat !== "number" ||
      !Number.isInteger(kbIat) ||
      kbIat > nowSec + skewSec ||
      nowSec - kbIat > maxKbAgeSec
    ) {
      return fail("SDJWT_KB_EXPIRED", "KB-JWT iat timestamp is expired or invalid.");
    }

    // Consume nonce ONLY after all cryptographic and policy checks succeed!
    if (input.nonceRegistry) {
      input.nonceRegistry.pruneExpired(nowSec);
      const fresh = input.nonceRegistry.consume(kbAud, kbNonce, exp);
      if (!fresh) {
        return fail("SDJWT_NONCE_REPLAYED", "KB-JWT nonce has already been redeemed (replay blocked).");
      }
    }
  }

  return {
    valid: true,
    reason: `Verified SD-JWT presentation with ${disclosedClaimNames.length} selectively disclosed claim(s).`,
    claims: disclosedClaims,
    issuer: iss,
    subject: sub,
    audience: aud,
    purpose,
    disclosedClaimNames,
    hiddenDigestCount: Math.max(0, sdDigests.length - rawDisclosures.length),
    issuedAt: iat,
    expiresAt: exp,
  };
}

// ─── ExternalConcierge Coordinator (Opt-In + AirGapAgent + A2aPolicyEngine + SD-JWT) ──

export interface ExternalConciergeOptions {
  /** Strictly opt-in; defaults to `false` (zero external contact unless Captain enables). */
  externalConciergeEnabled?: boolean;
  issuer?: string;
  issuerKeyPair?: Ed25519KeyPairPem;
  policyEngine?: A2aPolicyEngine;
  policyContext?: PolicyContext | (() => PolicyContext);
  nonceRegistry?: SdJwtNonceRegistry;
  /** Optional Phase v8.0 live RFC 9901 SD-JWT vault replacing the legacy ephemeral stub path. */
  sdJwtVault?: SdJwtCredentialVault;
  /** Optional Phase v8.0 WebAuthn L3 hardware presence manager gating hardware-bound kb+jwt signing. */
  hardwarePresenceAuth?: HardwarePresenceAuthManager;
  now?: () => Date;
}

/**
 * Opt-In External A2A / WebMCP Concierge combining:
 * - Default-off Captain opt-in gate (`externalConciergeEnabled: false` by default)
 * - `AirGapAgent` closed-purpose contextual privacy minimization + canary leak defense
 * - `A2aPolicyEngine` outbound screening (`handsOff`, `locked`, `visualTaint`, secret/path guard)
 * - RFC 9901-aligned Ed25519 Selective-Disclosure `SD-JWT` issuance, presentation, & verification
 */
export class ExternalConcierge {
  private enabled: boolean;
  private readonly issuer: string;
  private issuerKeyPair: Ed25519KeyPairPem | null;
  private readonly policyEngine: A2aPolicyEngine;
  private readonly policyContext?: PolicyContext | (() => PolicyContext);
  readonly nonceRegistry: SdJwtNonceRegistry;
  private readonly now: () => Date;
  private readonly pairwiseSeed: string;
  private readonly hardwarePresenceAuth?: HardwarePresenceAuthManager;
  private sdJwtVault: SdJwtCredentialVault | null;

  constructor(options: ExternalConciergeOptions = {}) {
    this.enabled = options.externalConciergeEnabled === true;
    this.issuer = options.issuer?.trim() || "urn:astra:local-concierge";
    // Lazily generate Ed25519 keys ONLY when opted in and needed (zero cold-boot cost!)
    this.issuerKeyPair = options.issuerKeyPair ?? null;
    this.policyEngine = options.policyEngine ?? new A2aPolicyEngine();
    this.policyContext = options.policyContext;
    this.nonceRegistry = options.nonceRegistry ?? new SdJwtNonceRegistry();
    this.now = options.now ?? (() => new Date());
    this.pairwiseSeed = randomBytes(32).toString("hex");
    this.hardwarePresenceAuth = options.hardwarePresenceAuth;
    this.sdJwtVault = options.sdJwtVault ?? null;
  }

  /** Returns the live RFC 9901 SD-JWT vault backed by `src/core/sdJwtConcierge.ts`. */
  getSdJwtVault(): SdJwtCredentialVault {
    if (!this.sdJwtVault) {
      this.sdJwtVault = new SdJwtCredentialVault({
        hardwareAuth: () => this.hardwarePresenceAuth ?? null,
        now: this.now,
      });
    }
    return this.sdJwtVault;
  }

  get externalConciergeEnabled(): boolean {
    return this.enabled;
  }

  /** Enables or disables the external concierge; enabling requires explicit `captainOptIn: true`. */
  setEnabled(enabled: boolean, options: { captainOptIn?: boolean } = {}): boolean {
    if (!enabled) {
      this.enabled = false;
      return this.enabled;
    }
    if (options.captainOptIn !== true) {
      return this.enabled;
    }
    this.enabled = true;
    return this.enabled;
  }

  private ensureIssuerKeyPair(): Ed25519KeyPairPem {
    if (!this.issuerKeyPair) {
      this.issuerKeyPair = generateConciergeEd25519KeyPair();
    }
    return this.issuerKeyPair;
  }

  getIssuerPublicKeyPem(): string | null {
    return this.issuerKeyPair?.publicKeyPem ?? null;
  }

  /**
   * Prepares an `AirGapAgent`-minimized external payload and issues an RFC-aligned SD-JWT
   * selective-disclosure presentation bound to `(audience, nonce, purpose)`.
   * Fails closed immediately whenever `externalConciergeEnabled === false`.
   */
  prepareExternalPresentation(input: {
    audience: string;
    purpose: string;
    taskDescription: string;
    userProfile: Readonly<Record<string, unknown>>;
    requestedFields?: readonly string[];
    taskOverrides?: Readonly<Record<string, unknown>>;
    revealFields?: readonly string[];
    nonce?: string;
    ttlSeconds?: number;
    policyContext?: PolicyContext;
  }): ExternalConciergeDispatchResult {
    const audience = input.audience.trim();
    const purpose = input.purpose.trim();

    if (!this.enabled) {
      return {
        ok: false,
        errorCode: "EXTERNAL_CONCIERGE_DISABLED",
        reason:
          "EXTERNAL_CONCIERGE_DISABLED: External A2A/WebMCP concierge is opt-in only and disabled by default.",
        purpose,
        audience,
      };
    }
    if (!audience || audience.includes("\u0000")) {
      return {
        ok: false,
        errorCode: "SDJWT_AUDIENCE_MISMATCH",
        reason: "External concierge requires a non-empty target audience without NUL bytes.",
        purpose,
        audience,
      };
    }
    if (
      input.nonce !== undefined &&
      (input.nonce.trim().length < 8 || input.nonce.includes("\u0000"))
    ) {
      return {
        ok: false,
        errorCode: "SDJWT_KB_NONCE_MISMATCH",
        reason: "External concierge nonce must be >= 8 chars without NUL bytes.",
        purpose,
        audience,
      };
    }

    const ctx =
      input.policyContext ??
      (typeof this.policyContext === "function" ? this.policyContext() : this.policyContext);

    const minimized = minimizeProfileWithAirGapAgent({
      purpose,
      taskDescription: input.taskDescription,
      userProfile: input.userProfile,
      requestedFields: input.requestedFields,
      taskOverrides: input.taskOverrides,
    });

    if (!minimized.ok) {
      return {
        ok: false,
        errorCode: minimized.errorCode,
        reason: minimized.reason,
        purpose,
        audience,
        strippedProfileFields: minimized.strippedProfileFields,
        rejectedRequestedFields: minimized.rejectedRequestedFields,
        blockedTaintedFields: minimized.blockedTaintedFields,
        promptInjectionDetected: minimized.promptInjectionDetected,
      };
    }

    const screened = this.policyEngine.screenConciergePayload({
      audience,
      purpose,
      payload: minimized.minimizedClaims,
      policyContext: ctx,
    });
    if (!screened.allowed) {
      return {
        ok: false,
        errorCode: "EXTERNAL_CONCIERGE_POLICY_BLOCKED",
        reason: screened.reason,
        purpose,
        audience,
        strippedProfileFields: minimized.strippedProfileFields,
        rejectedRequestedFields: minimized.rejectedRequestedFields,
        blockedTaintedFields: minimized.blockedTaintedFields,
        promptInjectionDetected: minimized.promptInjectionDetected,
      };
    }

    const rawTtl = input.ttlSeconds ?? SDJWT_DEFAULT_TTL_SECONDS;
    if (!Number.isFinite(rawTtl) || rawTtl <= 0 || rawTtl > SDJWT_MAX_TTL_SECONDS) {
      return {
        ok: false,
        errorCode: "SDJWT_INVALID_TIMESTAMPS",
        reason: `SD-JWT ttlSeconds must be finite in (0, ${SDJWT_MAX_TTL_SECONDS}].`,
        purpose,
        audience,
      };
    }

    const issuerKeys = this.ensureIssuerKeyPair();
    const nonce = input.nonce?.trim() || randomBytes(16).toString("base64url");
    const credential = issueSdJwtCredential({
      claims: screened.sanitizedPayload,
      issuer: this.issuer,
      audience,
      purpose,
      issuerKeyPair: issuerKeys,
      ttlSeconds: input.ttlSeconds,
      pairwiseSubjectSeed: this.pairwiseSeed,
      now: this.now,
    });

    const revealClaimNames =
      input.revealFields && input.revealFields.length > 0
        ? input.revealFields.filter((f) =>
            Object.prototype.hasOwnProperty.call(screened.sanitizedPayload, f),
          )
        : Object.keys(screened.sanitizedPayload);

    const presented = presentSdJwtSelectiveDisclosure({
      credential,
      revealClaimNames,
      audience,
      nonce,
      now: this.now,
    });

    const revealedObject: Record<string, unknown> = {};
    for (const k of presented.revealedClaims) {
      revealedObject[k] = screened.sanitizedPayload[k];
    }

    return {
      ok: true,
      reason: minimized.reason,
      purpose,
      audience,
      minimizedClaims: revealedObject,
      disclosedFields: presented.revealedClaims,
      strippedProfileFields: minimized.strippedProfileFields,
      rejectedRequestedFields: minimized.rejectedRequestedFields,
      blockedTaintedFields: minimized.blockedTaintedFields,
      promptInjectionDetected: minimized.promptInjectionDetected,
      sdJwtPresentation: presented.presentation,
      issuerPublicKeyPem: issuerKeys.publicKeyPem,
      nonce,
    };
  }

  /** Verifies an incoming/presented SD-JWT using this concierge's replay registry. */
  verifyPresentation(input: {
    presentation: string;
    issuerPublicKeyPem?: string;
    expectedAudience: string;
    expectedNonce: string;
    expectedPurpose?: string;
    requireKeyBinding?: boolean;
  }): SdJwtVerificationResult {
    const pubPem = input.issuerPublicKeyPem ?? this.issuerKeyPair?.publicKeyPem ?? "";
    return verifySdJwtPresentation({
      presentation: input.presentation,
      issuerPublicKeyPem: pubPem,
      expectedAudience: input.expectedAudience,
      expectedNonce: input.expectedNonce,
      expectedIssuer: input.issuerPublicKeyPem ? undefined : this.issuer,
      expectedPurpose: input.expectedPurpose,
      requireKeyBinding: input.requireKeyBinding,
      nonceRegistry: this.nonceRegistry,
      now: this.now,
    });
  }

  /**
   * Phase v8.0 live RFC 9901 SD-JWT selective disclosure presentation from the encrypted
   * credential vault (`concierge-sdjwt-vault.enc`), gated by Captain opt-in, `A2aPolicyEngine`
   * outbound policy screening, zero-leak wire audit, and optional WebAuthn L3 hardware presence.
   */
  async presentRfc9901VaultCredential(input: {
    credentialId: string;
    revealClaimNames: readonly string[];
    audience: string;
    nonce?: string;
    hardwarePresenceReceiptId?: string;
    policyContext?: PolicyContext;
  }): Promise<
    Rfc9901PresentationBuildResult & {
      readonly issuerPublicKeyPem?: string;
      readonly conciergeErrorCode?: ConciergeErrorCode;
    }
  > {
    if (!this.enabled) {
      return {
        ok: false,
        conciergeErrorCode: "EXTERNAL_CONCIERGE_DISABLED",
        reason:
          "EXTERNAL_CONCIERGE_DISABLED: External A2A/WebMCP concierge is opt-in only and disabled by default.",
      };
    }
    const ctx =
      input.policyContext ??
      (typeof this.policyContext === "function" ? this.policyContext() : this.policyContext);
    const screened = this.policyEngine.screenConciergePayload({
      audience: input.audience.trim(),
      purpose: "rfc9901_selective_disclosure",
      payload: { revealedFieldCount: input.revealClaimNames.length },
      policyContext: ctx,
    });
    if (!screened.allowed) {
      return {
        ok: false,
        conciergeErrorCode: "EXTERNAL_CONCIERGE_POLICY_BLOCKED",
        reason: screened.reason,
      };
    }
    const nonce = input.nonce?.trim() || randomBytes(16).toString("base64url");
    return this.getSdJwtVault().approveAndPresent({
      credentialId: input.credentialId,
      revealClaimNames: input.revealClaimNames,
      audience: input.audience,
      nonce,
      hardwarePresenceReceiptId: input.hardwarePresenceReceiptId,
    });
  }

  /** Verifies a live RFC 9901 SD-JWT (`dc+sd-jwt` / `vc+sd-jwt` + `kb+jwt`) with replay defense. */
  verifyRfc9901Presentation(input: {
    presentation: string;
    issuerPublicKeyPem: string;
    expectedAudience: string;
    expectedNonce: string;
    expectedIssuer?: string;
    expectedVct?: string;
    enforceReplayProtection?: boolean;
  }): Rfc9901VerificationResult {
    return verifyRfc9901SdJwt({
      ...input,
      ...(input.enforceReplayProtection !== false
        ? { replayRegistry: this.getSdJwtVault().replayRegistry }
        : {}),
      now: this.now,
    });
  }
}
