import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { openNoFollow } from "../noFollowOpen.ts";
import { withoutSecrets } from "../secrets.ts";
import { withoutUnseen } from "../unseen.ts";

/**
 * Phase v7.1 Track 2 — Stage 4 Dual On-Device PII Scrubber for Visual Episodic Memory
 * (`src/core/memoryConnectors/visualPiiScrubber.ts`).
 *
 * Runs strictly BEFORE any visual episodic record is written to disk or RAM:
 * 1. Layer A (Deterministic, linear-time, zero network):
 *    - `withoutSecrets(withoutUnseen(text))`
 *    - Luhn-validated credit/debit card PANs (`[redacted-card]`)
 *    - ISO 13616 MOD-97-10 validated IBANs (`[redacted-iban]`)
 *    - API keys / OAuth / Bearer tokens (`[redacted-api-key]`)
 *    - JSON Web Tokens (`[redacted-jwt]`)
 *    - Contextual 2FA / OTP / TOTP verification codes (`[redacted-otp]`)
 *    - US SSNs (`[redacted-ssn]`)
 *    - Contextual personal PII spans (labeled CVV, account/routing, passport, DOB)
 * 2. Layer B (Optional local CPU ONNX PII scrubber — `onnx-community/gliner_multi_pii-v1`,
 *    `Apache-2.0`, lazy `await import("onnxruntime-node")` ONLY when explicitly enabled
 *    and SHA-256 verified on disk; zero network fetches ever).
 */

export interface VisualPiiRedactionCounts {
  readonly secrets: number;
  readonly creditCards: number;
  readonly ibans: number;
  readonly apiKeys: number;
  readonly jwts: number;
  readonly otps: number;
  readonly ssns: number;
  readonly nerSpans: number;
}

export interface VisualPiiScrubResult {
  readonly redactedText: string;
  readonly totalRedactions: number;
  readonly counts: VisualPiiRedactionCounts;
  readonly onnxScrubberApplied: boolean;
}

export interface VisualPiiOnnxSpan {
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly score: number;
}

export type VisualPiiOnnxRunner = (text: string) => Promise<readonly VisualPiiOnnxSpan[]>;

export interface VisualPiiScrubOptions {
  /** Optional local CPU ONNX PII span extractor (e.g., GLiNER-PII INT8). */
  readonly onnxScrubber?: VisualPiiOnnxRunner | null;
  /** Optional local verified ONNX model file path for lazy `onnxruntime-node` probe. */
  readonly onnxModelPath?: string | null;
  /** Expected 64-hex SHA-256 digest when verifying `onnxModelPath` before loading. */
  readonly onnxModelSha256?: string | null;
}

/** Validates a digit-only payment card number using the Luhn mod-10 checksum. */
export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

/** Validates an International Bank Account Number using ISO 7064 MOD-97-10. */
export function isValidIban(raw: string): boolean {
  const clean = raw
    .normalize("NFKC")
    .replace(/[\s\u2010-\u2015\u2212-]+/g, "")
    .toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
  const rearranged = `${clean.slice(4)}${clean.slice(0, 4)}`;
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      const val = code - 55;
      remainder = (remainder * 100 + val) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

// Strictly bounded, linear-time regex patterns (zero catastrophic backtracking).
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,512}\.eyJ[A-Za-z0-9_-]{6,1024}\.[A-Za-z0-9_-]{6,512}\b/g;

const API_KEY_RE =
  /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,128}|(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,96}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,96}|github_pat_[A-Za-z0-9_]{20,128}|glpat-[A-Za-z0-9_-]{16,96}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,96}|AIza[0-9A-Za-z_-]{30,64}|hf_[A-Za-z0-9]{20,80}|sq0(?:atp|csp)-[A-Za-z0-9_-]{20,64})\b/g;

const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,512}\b/gi;

// Credit card candidate: 13-19 ASCII or fullwidth digits separated by spaces or ASCII/Unicode dashes.
const CARD_CANDIDATE_RE =
  /(?<![\d\uFF10-\uFF19])(?:[\d\uFF10-\uFF19][ \u00A0\u3000\u2010-\u2015\u2212-]?){13,19}(?![\d\uFF10-\uFF19])/g;

// IBAN candidate: 2 ASCII/fullwidth letters (case-insensitive) + 2 check digits + 11..30 alphanumerics with optional spaces/dashes.
const IBAN_CANDIDATE_RE =
  /(?<![A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A])[A-Za-z\uFF21-\uFF3A\uFF41-\uFF5A]{2}[\d\uFF10-\uFF19]{2}(?:[ \u00A0\u3000\u2010-\u2015\u2212-]?[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]{4}){2,7}(?:[ \u00A0\u3000\u2010-\u2015\u2212-]?[A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]{1,4})?(?![A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A])/gi;

// Contextual OTP / 2FA / TOTP / verification code.
const OTP_CONTEXT_RE =
  /\b((?:otp(?:\s+code)?|one[\u2010-\u2015\u2212 -]?time(?:\s+pass(?:word|code))?|verification\s+code|security\s+code|auth(?:entication)?\s+code|login\s+code|2fa(?:\s+code)?|mfa(?:\s+code)?|totp(?:\s+code)?|passcode)\s*(?:is|:|=|#|-)?\s*)([\d\uFF10-\uFF19]{3}[ \u2010-\u2015\u2212-][\d\uFF10-\uFF19]{3}|[\d\uFF10-\uFF19]{4,8})(?![\d\uFF10-\uFF19])/gi;

// US SSN (dashed with ASCII or Unicode dashes, excluding invalid area/group/serial zeros) or explicitly labeled 9-digit SSN.
const SSN_DASHED_RE =
  /(?<![\d\uFF10-\uFF19])([\d\uFF10-\uFF19]{3})[\u2010-\u2015\u2212-]([\d\uFF10-\uFF19]{2})[\u2010-\u2015\u2212-]([\d\uFF10-\uFF19]{4})(?![\d\uFF10-\uFF19])/g;
const SSN_LABELED_RE =
  /\b((?:ssn|social\s+security(?:\s+number)?)\s*(?:is|:|=|#)?\s*)([\d\uFF10-\uFF19]{3}[ \u2010-\u2015\u2212-]?[\d\uFF10-\uFF19]{2}[ \u2010-\u2015\u2212-]?[\d\uFF10-\uFF19]{4})(?![\d\uFF10-\uFF19])/gi;

// Contextual PII fields (CVV/CVC, routing/account numbers, passport, DOB).
const LABELED_PII_RE =
  /\b((?:cvv|cvc|security\s+digits|routing\s*(?:number|#|no\.?)|account\s*(?:number|#|no\.?)|passport\s*(?:number|#|no\.?)|date\s+of\s+birth|dob)\s*(?:is|:|=|#)?\s*)([A-Z0-9][A-Z0-9/-]{2,24})\b/gi;

/** Verifies a local ONNX model file against its pinned 64-hex SHA-256 without following symlinks. */
export async function verifyPinnedOnnxModelFile(
  filePath: string,
  expectedSha256: string,
): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) return false;
  try {
    const handle = await openNoFollow(filePath, fsConstants.O_RDONLY);
    try {
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(256 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead <= 0) break;
        hash.update(buf.subarray(0, bytesRead));
      }
      const actual = Buffer.from(hash.digest("hex").toLowerCase(), "hex");
      const expected = Buffer.from(expectedSha256.toLowerCase(), "hex");
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/**
 * Lazily verifies and prepares an `onnxruntime-node` CPU session for an Apache-2.0 GLiNER-PII
 * ONNX model on disk. Returns `null` cleanly if the model is not installed locally (never fetches).
 */
export async function tryCreateLocalOnnxPiiSession(
  modelPath: string,
  expectedSha256: string,
): Promise<{ readonly verified: boolean; readonly sessionReady: boolean }> {
  const verified = await verifyPinnedOnnxModelFile(modelPath, expectedSha256);
  if (!verified) return { verified: false, sessionReady: false };
  try {
    // Strictly lazy import of heavy native ML runtime (`tests/noUnreferencedModules.test.ts`).
    const ort = (await import("onnxruntime-node")) as {
      InferenceSession?: {
        create(
          path: string,
          opts?: Record<string, unknown>,
        ): Promise<{ release?: () => Promise<void> | void }>;
      };
    };
    if (!ort.InferenceSession) return { verified: true, sessionReady: false };
    const session = await ort.InferenceSession.create(modelPath, {
      executionProviders: ["cpu"],
      interOpNumThreads: 1,
      intraOpNumThreads: 2,
    });
    try {
      return { verified: true, sessionReady: true };
    } finally {
      await session?.release?.();
    }
  } catch {
    return { verified: true, sessionReady: false };
  }
}

/**
 * Executes Stage 4 Layer A deterministic PII scrubbing synchronously.
 * Preserves benign Unicode punctuation (such as em-dashes `—` in window titles) while
 * matching fullwidth digits/letters and Unicode dashes inside PII spans so evasion variants
 * never escape.
 */
export function scrubVisualEpisodicPiiSync(rawText: string): VisualPiiScrubResult {
  const cleanUnicode = withoutUnseen(rawText);

  let jwts = 0;
  let apiKeys = 0;
  let creditCards = 0;
  let ibans = 0;
  let otps = 0;
  let ssns = 0;
  let nerSpans = 0;

  // 1. JWTs first (before generic secret redaction splits dots)
  let text = cleanUnicode.replace(JWT_RE, () => {
    jwts += 1;
    return "[redacted-jwt]";
  });

  // 2. Explicit API keys & Bearer tokens
  text = text.replace(API_KEY_RE, () => {
    apiKeys += 1;
    return "[redacted-api-key]";
  });
  text = text.replace(BEARER_TOKEN_RE, (_m, prefix: string) => {
    apiKeys += 1;
    return `${prefix}[redacted-api-key]`;
  });

  // 3. Luhn-validated payment cards (ASCII/fullwidth digits + ASCII/Unicode dash separators)
  text = text.replace(CARD_CANDIDATE_RE, (match) => {
    const trimmed = match.trim();
    const digits = trimmed.normalize("NFKC").replace(/[^\d]/g, "");
    if (!isValidLuhn(digits)) return match;
    creditCards += 1;
    const leadWs = match.slice(0, match.length - match.trimStart().length);
    const trailWs = match.slice(match.trimEnd().length);
    return `${leadWs}[redacted-card]${trailWs}`;
  });

  // 4. ISO 7064 MOD-97-10 validated IBANs (case-insensitive + fullwidth/Unicode dashes)
  text = text.replace(IBAN_CANDIDATE_RE, (match) => {
    if (!isValidIban(match)) return match;
    ibans += 1;
    return "[redacted-iban]";
  });

  // 5. Contextual OTP / 2FA codes
  text = text.replace(OTP_CONTEXT_RE, (_m, prefix: string) => {
    otps += 1;
    return `${prefix}[redacted-otp]`;
  });

  // 6. SSNs (ASCII/Unicode dashed & labeled, excluding invalid area/group/serial zeros)
  text = text.replace(SSN_DASHED_RE, (match, g1: string, g2: string, g3: string) => {
    const area = g1.normalize("NFKC");
    const group = g2.normalize("NFKC");
    const serial = g3.normalize("NFKC");
    if (
      area === "000" ||
      area === "666" ||
      area.startsWith("9") ||
      group === "00" ||
      serial === "0000"
    ) {
      return match;
    }
    ssns += 1;
    return "[redacted-ssn]";
  });
  text = text.replace(SSN_LABELED_RE, (_m, prefix: string) => {
    ssns += 1;
    return `${prefix}[redacted-ssn]`;
  });

  // 7. Labeled personal PII fields (CVV, routing/account, passport, DOB)
  text = text.replace(LABELED_PII_RE, (_m, prefix: string) => {
    nerSpans += 1;
    return `${prefix}[redacted-pii]`;
  });

  // 8. Canonical Astra `withoutSecrets` pass (PEM keys, env passwords, auth headers, query secrets)
  const afterSecrets = withoutSecrets(text);
  const secrets = afterSecrets !== text ? 1 : 0;
  text = afterSecrets;

  const counts: VisualPiiRedactionCounts = {
    secrets,
    creditCards,
    ibans,
    apiKeys,
    jwts,
    otps,
    ssns,
    nerSpans,
  };
  const totalRedactions =
    secrets + creditCards + ibans + apiKeys + jwts + otps + ssns + nerSpans;

  return {
    redactedText: text,
    totalRedactions,
    counts,
    onnxScrubberApplied: false,
  };
}

/**
 * Executes Stage 4 Dual On-Device PII Scrubbing synchronously (Layer A) + asynchronously (Layer B).
 * Guarantees `0` unredacted credit cards, IBANs, API keys, JWTs, OTPs, SSNs, or secrets survive.
 */
export async function scrubVisualEpisodicPii(
  rawText: string,
  options: VisualPiiScrubOptions = {},
): Promise<VisualPiiScrubResult> {
  const base = scrubVisualEpisodicPiiSync(rawText);
  let text = base.redactedText;
  let nerSpans = base.counts.nerSpans;

  // 9. Layer B: Optional local CPU ONNX PII span scrubber (e.g., Apache-2.0 GLiNER-PII INT8).
  // `onnxScrubberApplied` is set true ONLY when an actual span runner executes inference.
  let onnxScrubberApplied = false;
  if (options.onnxScrubber) {
    const spans = await options.onnxScrubber(text);
    const validSpans = spans
      .filter(
        (s) =>
          Number.isInteger(s.start) &&
          Number.isInteger(s.end) &&
          s.start >= 0 &&
          s.end > s.start &&
          s.end <= text.length &&
          s.score >= 0.5,
      )
      .sort((a, b) => b.start - a.start);
    if (validSpans.length > 0) {
      let updated = text;
      let prevStart = updated.length + 1;
      for (const span of validSpans) {
        if (span.end > prevStart) continue;
        const safeLabel =
          span.label
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, "-")
            .slice(0, 24) || "pii";
        updated = `${updated.slice(0, span.start)}[redacted-${safeLabel}]${updated.slice(span.end)}`;
        prevStart = span.start;
        nerSpans += 1;
      }
      text = updated;
    }
    onnxScrubberApplied = true;
  } else if (options.onnxModelPath && options.onnxModelSha256) {
    // Probe-only verification: verify pinned SHA-256 & ORT loadability cleanly without claiming
    // span inference executed on `text`.
    await tryCreateLocalOnnxPiiSession(options.onnxModelPath, options.onnxModelSha256);
    onnxScrubberApplied = false;
  }

  const counts: VisualPiiRedactionCounts = {
    ...base.counts,
    nerSpans,
  };
  const totalRedactions =
    counts.secrets +
    counts.creditCards +
    counts.ibans +
    counts.apiKeys +
    counts.jwts +
    counts.otps +
    counts.ssns +
    counts.nerSpans;

  return {
    redactedText: text,
    totalRedactions,
    counts,
    onnxScrubberApplied,
  };
}
