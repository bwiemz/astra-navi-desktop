import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { withoutSecrets } from "./secrets.ts";

/**
 * Pure cryptographic IETF RFC 9901 SD-JWT + `kb+jwt` signing, selective presentation,
 * wire-leak audit, and fail-closed verifier (`ES256` IEEE P1363 & `EdDSA` Ed25519)
 * (`src/core/sdJwtCrypto.ts`).
 */

export const RFC9901_MAX_PRESENTATION_BYTES = 65_536 as const;
export const RFC9901_MAX_DISCLOSURES = 64 as const;
export const RFC9901_DEFAULT_TTL_SECONDS = 86_400 as const;
export const RFC9901_MAX_TTL_SECONDS = 365 * 86_400;
export const RFC9901_DEFAULT_DECOY_DIGESTS = 3 as const;

export type Rfc9901SigningAlg = "ES256" | "EdDSA";
export type Rfc9901CredentialTyp = "dc+sd-jwt" | "vc+sd-jwt";

export type Rfc9901ErrorCode =
  | "SDJWT_MALFORMED"
  | "SDJWT_INVALID_HEADER"
  | "SDJWT_INVALID_SIGNATURE"
  | "SDJWT_UNSUPPORTED_SD_ALG"
  | "SDJWT_DUPLICATE_DIGEST"
  | "SDJWT_EXPIRED"
  | "SDJWT_INVALID_TIMESTAMPS"
  | "SDJWT_ISSUER_MISMATCH"
  | "SDJWT_VCT_MISMATCH"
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
  | "SDJWT_NONCE_REPLAYED"
  | "SDJWT_HARDWARE_PRESENCE_REQUIRED"
  | "SDJWT_WIRE_LEAK_DETECTED"
  | "SDJWT_CREDENTIAL_NOT_FOUND";

export interface Rfc9901KeyPairPem {
  readonly alg: Rfc9901SigningAlg;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export interface Rfc9901IssuedCredential {
  readonly id: string;
  readonly label: string;
  readonly typ: Rfc9901CredentialTyp;
  readonly alg: Rfc9901SigningAlg;
  readonly holderAlg: Rfc9901SigningAlg;
  readonly vct: string;
  readonly issuer: string;
  readonly subject: string;
  readonly issuerJwt: string;
  readonly issuerPublicKeyPem: string;
  readonly holderPublicKeyPem: string;
  readonly holderPrivateKeyPem: string;
  readonly disclosures: Readonly<Record<string, string>>;
  readonly disclosureDigests: Readonly<Record<string, string>>;
  readonly claims: Readonly<Record<string, unknown>>;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly decoyDigestCount: number;
  readonly hardwareBound: boolean;
  readonly createdAt: string;
}

export interface Rfc9901WireLeakAudit {
  readonly clean: boolean;
  readonly leakedClaimNames: readonly string[];
  readonly leakedValues: readonly string[];
}

export interface Rfc9901PresentationBuildResult {
  readonly ok: boolean;
  readonly errorCode?: Rfc9901ErrorCode;
  readonly reason: string;
  readonly presentation?: string;
  readonly revealedClaims?: Readonly<Record<string, unknown>>;
  readonly revealedClaimNames?: readonly string[];
  readonly withheldClaimNames?: readonly string[];
  readonly sdHash?: string;
  readonly audience?: string;
  readonly nonce?: string;
  readonly wireLeakAudit?: Rfc9901WireLeakAudit;
}

export interface Rfc9901VerificationResult {
  readonly valid: boolean;
  readonly errorCode?: Rfc9901ErrorCode;
  readonly reason: string;
  readonly typ?: string;
  readonly alg?: Rfc9901SigningAlg;
  readonly issuer?: string;
  readonly subject?: string;
  readonly vct?: string;
  readonly audience?: string;
  readonly nonce?: string;
  readonly sdHash?: string;
  readonly claims?: Record<string, unknown>;
  readonly disclosedClaimNames?: readonly string[];
  readonly hiddenDigestCount?: number;
  readonly issuedAt?: number;
  readonly expiresAt?: number;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const RESERVED_SDJWT_CLAIMS: ReadonlySet<string> = new Set([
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
  "vct",
  "nonce",
  "sd_hash",
  "__proto__",
  "constructor",
  "prototype",
]);

function base64UrlEncode(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function decodeBase64UrlStrict(b64u: string): Buffer | null {
  if (!b64u || !BASE64URL_RE.test(b64u)) return null;
  try {
    const buf = Buffer.from(b64u, "base64url");
    if (buf.toString("base64url") !== b64u) return null;
    return buf;
  } catch {
    return null;
  }
}

export function sha256Base64UrlAscii(asciiStr: string): string {
  return createHash("sha256").update(asciiStr, "ascii").digest("base64url");
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    const pad = Buffer.alloc(Math.max(1, bufA.length));
    timingSafeEqual(pad, pad);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function constantTimeDigestIndex(target: string, list: readonly string[]): number {
  let found = -1;
  for (let i = 0; i < list.length; i += 1) {
    if (constantTimeStringEqual(target, list[i] ?? "")) found = i;
  }
  return found;
}

export function generateRfc9901KeyPair(alg: Rfc9901SigningAlg = "ES256"): Rfc9901KeyPairPem {
  if (alg === "ES256") {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    return {
      alg,
      publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
  }
  const pair = generateKeyPairSync("ed25519");
  return {
    alg: "EdDSA",
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function publicKeyToCnfJwk(publicKey: KeyObject, alg: Rfc9901SigningAlg): Record<string, string> {
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  if (alg === "ES256") {
    if (
      jwk["kty"] !== "EC" ||
      jwk["crv"] !== "P-256" ||
      typeof jwk["x"] !== "string" ||
      typeof jwk["y"] !== "string"
    ) {
      throw new Error("ES256 holder key must be EC P-256.");
    }
    return { kty: "EC", crv: "P-256", x: jwk["x"], y: jwk["y"] };
  }
  if (jwk["kty"] !== "OKP" || jwk["crv"] !== "Ed25519" || typeof jwk["x"] !== "string") {
    throw new Error("EdDSA holder key must be OKP Ed25519.");
  }
  return { kty: "OKP", crv: "Ed25519", x: jwk["x"] };
}

function importJwkForAlg(jwk: Record<string, unknown>, alg: Rfc9901SigningAlg): KeyObject | null {
  try {
    if (alg === "ES256") {
      if (
        jwk["kty"] !== "EC" ||
        jwk["crv"] !== "P-256" ||
        typeof jwk["x"] !== "string" ||
        typeof jwk["y"] !== "string" ||
        !BASE64URL_RE.test(jwk["x"]) ||
        !BASE64URL_RE.test(jwk["y"])
      ) {
        return null;
      }
      return createPublicKey({
        key: { kty: "EC", crv: "P-256", x: jwk["x"], y: jwk["y"] },
        format: "jwk",
      });
    }
    if (
      jwk["kty"] !== "OKP" ||
      jwk["crv"] !== "Ed25519" ||
      typeof jwk["x"] !== "string" ||
      !BASE64URL_RE.test(jwk["x"])
    ) {
      return null;
    }
    return createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: jwk["x"] },
      format: "jwk",
    });
  } catch {
    return null;
  }
}

function signJwsCompact(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKeyPem: string,
  alg: Rfc9901SigningAlg,
): string {
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload),
  )}`;
  const privKey = createPrivateKey(privateKeyPem);
  const sigBuf =
    alg === "ES256"
      ? cryptoSign("sha256", Buffer.from(signingInput, "ascii"), {
          key: privKey,
          dsaEncoding: "ieee-p1363",
        })
      : cryptoSign(null, Buffer.from(signingInput, "ascii"), privKey);
  return `${signingInput}.${sigBuf.toString("base64url")}`;
}

function verifyJwsSignature(
  signingInput: string,
  sigBuf: Buffer,
  publicKey: KeyObject,
  alg: Rfc9901SigningAlg,
): boolean {
  try {
    if (sigBuf.length !== 64) return false;
    return alg === "ES256"
      ? cryptoVerify(
          "sha256",
          Buffer.from(signingInput, "ascii"),
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          sigBuf,
        )
      : cryptoVerify(null, Buffer.from(signingInput, "ascii"), publicKey, sigBuf);
  } catch {
    return false;
  }
}

export class Rfc9901ReplayRegistry {
  private readonly consumed = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = Math.max(64, Math.trunc(options.maxEntries ?? 4_096));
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

export function issueRfc9901SdJwt(input: {
  id?: string;
  label: string;
  vct: string;
  issuer?: string;
  subject?: string;
  typ?: Rfc9901CredentialTyp;
  claims: Readonly<Record<string, unknown>>;
  issuerKeyPair: Rfc9901KeyPairPem;
  holderKeyPair?: Rfc9901KeyPairPem;
  ttlSeconds?: number;
  decoyDigestCount?: number;
  hardwareBound?: boolean;
  now?: () => Date;
}): Rfc9901IssuedCredential {
  const issuer = input.issuer?.trim() || "https://issuer.astra-navi.local";
  const subject = input.subject?.trim() || `did:key:astra:${randomBytes(12).toString("hex")}`;
  const vct = input.vct.trim();
  const label = withoutSecrets(input.label).trim().slice(0, 160) || "SD-JWT Credential";
  const typ: Rfc9901CredentialTyp = input.typ ?? "dc+sd-jwt";

  if (!vct || vct.includes("\u0000")) {
    throw new Error("RFC 9901 SD-JWT requires a non-empty vct without NUL bytes.");
  }
  if (issuer.includes("\u0000") || subject.includes("\u0000")) {
    throw new Error("RFC 9901 SD-JWT issuer and subject must not contain NUL bytes.");
  }
  const rawTtl = input.ttlSeconds ?? RFC9901_DEFAULT_TTL_SECONDS;
  if (!Number.isFinite(rawTtl) || rawTtl <= 0 || rawTtl > RFC9901_MAX_TTL_SECONDS) {
    throw new Error(`RFC 9901 ttlSeconds must be finite in (0, ${RFC9901_MAX_TTL_SECONDS}].`);
  }

  const nowDate = (input.now ?? (() => new Date()))();
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const expSec = nowSec + Math.trunc(rawTtl);
  const holderKeys = input.holderKeyPair ?? generateRfc9901KeyPair(input.issuerKeyPair.alg);
  const cnfJwk = publicKeyToCnfJwk(createPublicKey(holderKeys.publicKeyPem), holderKeys.alg);

  const disclosures: Record<string, string> = {};
  const disclosureDigests: Record<string, string> = {};
  const cleanClaims: Record<string, unknown> = {};
  const sdList: string[] = [];

  for (const claimName of Object.keys(input.claims)) {
    if (!claimName || RESERVED_SDJWT_CLAIMS.has(claimName) || claimName.includes("\u0000")) {
      throw new Error(`Reserved or invalid SD-JWT claim name "${claimName}".`);
    }
    const claimVal = input.claims[claimName];
    if (claimVal === undefined) continue;
    const salt = randomBytes(16).toString("base64url");
    const discB64 = base64UrlEncode(JSON.stringify([salt, claimName, claimVal]));
    const digest = sha256Base64UrlAscii(discB64);
    disclosures[claimName] = discB64;
    disclosureDigests[claimName] = digest;
    cleanClaims[claimName] = claimVal;
    sdList.push(digest);
  }
  if (Object.keys(disclosures).length === 0) {
    throw new Error("RFC 9901 SD-JWT requires at least one selectively disclosable claim.");
  }

  const decoyCount = Math.max(
    0,
    Math.min(32, Math.trunc(input.decoyDigestCount ?? RFC9901_DEFAULT_DECOY_DIGESTS)),
  );
  for (let i = 0; i < decoyCount; i += 1) {
    sdList.push(sha256Base64UrlAscii(randomBytes(24).toString("base64url")));
  }
  sdList.sort();

  const issuerJwt = signJwsCompact(
    { alg: input.issuerKeyPair.alg, typ },
    {
      iss: issuer,
      sub: subject,
      vct,
      iat: nowSec,
      exp: expSec,
      _sd_alg: "sha-256",
      _sd: sdList,
      cnf: { jwk: cnfJwk },
    },
    input.issuerKeyPair.privateKeyPem,
    input.issuerKeyPair.alg,
  );

  return {
    id: input.id?.trim() || `sdjwt_${randomUUID()}`,
    label,
    typ,
    alg: input.issuerKeyPair.alg,
    holderAlg: holderKeys.alg,
    vct,
    issuer,
    subject,
    issuerJwt,
    issuerPublicKeyPem: input.issuerKeyPair.publicKeyPem,
    holderPublicKeyPem: holderKeys.publicKeyPem,
    holderPrivateKeyPem: holderKeys.privateKeyPem,
    disclosures,
    disclosureDigests,
    claims: cleanClaims,
    issuedAt: nowSec,
    expiresAt: expSec,
    decoyDigestCount: decoyCount,
    hardwareBound: input.hardwareBound === true,
    createdAt: nowDate.toISOString(),
  };
}

/**
 * What the clock, a digest or chance put in a presentation: "4829" turns up in it now and then
 * without being his. Left out only where it stands, and only in the form it has there.
 */
const BY_CHANCE_IN_JWT =
  /"(?:iat|exp)":\d{10}(?!\d)|"(?:sd_hash|x|y)":"[\w-]{43}"|"_sd":\[(?:"[\w-]{43}",?)*\]|"nonce":"[\w-]{8,}"|"sub":"did:key:astra:[0-9a-f]{24}"/g;
const SALT_OF_DISCLOSURE = /^\["[\w-]{22}"/;
/** 64 bytes, as both ES256 and EdDSA sign. */
const SIGNATURE = /^[\w-]{86}$/;

/** What can be read in a segment of a presentation. One that is not JSON is read as it stands, too. */
function readableIn(segment: string): string {
  const decoded = decodeBase64UrlStrict(segment)?.toString("utf8") ?? "";
  if (decoded.startsWith("{")) return decoded.replace(BY_CHANCE_IN_JWT, "");
  if (decoded.startsWith("[")) return decoded.replace(SALT_OF_DISCLOSURE, "[");
  return `${segment}\n${decoded}`;
}

export function auditSdJwtWireLeakage(
  presentation: string,
  allClaims: Readonly<Record<string, unknown>>,
  revealedClaimNames: readonly string[],
): Rfc9901WireLeakAudit {
  const revealedSet = new Set(revealedClaimNames);
  const parts = presentation.split("~");
  const combined = parts
    .flatMap((part) => part.split(".").filter((text, at) => at !== 2 || !SIGNATURE.test(text)))
    .map(readableIn)
    .join("\n");
  const revealedValueStrings = new Set<string>();
  for (const name of revealedSet) {
    const rv = allClaims[name];
    const rvStr = typeof rv === "string" ? rv : JSON.stringify(rv);
    if (typeof rvStr === "string") revealedValueStrings.add(rvStr);
  }
  const leakedClaimNames: string[] = [];
  const leakedValues: string[] = [];

  for (const claimName of Object.keys(allClaims)) {
    if (revealedSet.has(claimName)) continue;
    if (combined.includes(`"${claimName}"`)) leakedClaimNames.push(claimName);
    const val = allClaims[claimName];
    const strVal = typeof val === "string" ? val : JSON.stringify(val);
    if (
      typeof strVal === "string" &&
      strVal.length >= 3 &&
      !revealedValueStrings.has(strVal) &&
      combined.includes(strVal)
    ) {
      leakedValues.push(claimName);
    }
  }

  return {
    clean: leakedClaimNames.length === 0 && leakedValues.length === 0,
    leakedClaimNames,
    leakedValues,
  };
}

export function buildRfc9901Presentation(input: {
  credential: Rfc9901IssuedCredential;
  revealClaimNames: readonly string[];
  audience: string;
  nonce: string;
  now?: () => Date;
}): Rfc9901PresentationBuildResult {
  const audience = input.audience.trim();
  const nonce = input.nonce.trim();
  if (!audience || audience.includes("\u0000")) {
    return {
      ok: false,
      errorCode: "SDJWT_KB_AUDIENCE_MISMATCH",
      reason: "SD-JWT presentation requires a non-empty audience without NUL bytes.",
    };
  }
  if (nonce.length < 8 || nonce.includes("\u0000")) {
    return {
      ok: false,
      errorCode: "SDJWT_KB_NONCE_MISMATCH",
      reason: "SD-JWT presentation requires a nonce (>= 8 chars) without NUL bytes.",
    };
  }

  const allClaimNames = Object.keys(input.credential.disclosures);
  const seen = new Set<string>();
  const revealedClaimNames: string[] = [];
  const selectedDisclosures: string[] = [];
  const revealedClaims: Record<string, unknown> = {};

  for (const rawName of input.revealClaimNames) {
    if (seen.has(rawName)) continue;
    if (Object.prototype.hasOwnProperty.call(input.credential.disclosures, rawName)) {
      seen.add(rawName);
      revealedClaimNames.push(rawName);
      selectedDisclosures.push(input.credential.disclosures[rawName] as string);
      revealedClaims[rawName] = input.credential.claims[rawName];
    }
  }
  const withheldClaimNames = allClaimNames.filter((k) => !seen.has(k));

  const sdJwtPrefix =
    selectedDisclosures.length > 0
      ? `${input.credential.issuerJwt}~${selectedDisclosures.join("~")}~`
      : `${input.credential.issuerJwt}~`;
  const sdHash = sha256Base64UrlAscii(sdJwtPrefix);

  const nowSec = Math.floor((input.now ?? (() => new Date()))().getTime() / 1000);
  const kbJwt = signJwsCompact(
    { alg: input.credential.holderAlg, typ: "kb+jwt" },
    { iat: nowSec, aud: audience, nonce, sd_hash: sdHash },
    input.credential.holderPrivateKeyPem,
    input.credential.holderAlg,
  );

  const presentation = `${sdJwtPrefix}${kbJwt}`;
  const wireLeakAudit = auditSdJwtWireLeakage(
    presentation,
    input.credential.claims,
    revealedClaimNames,
  );
  if (!wireLeakAudit.clean) {
    return {
      ok: false,
      errorCode: "SDJWT_WIRE_LEAK_DETECTED",
      reason: `Refused SD-JWT transmission: withheld claim(s) detected in wire audit (${[...wireLeakAudit.leakedClaimNames, ...wireLeakAudit.leakedValues].join(", ")}).`,
      wireLeakAudit,
    };
  }

  return {
    ok: true,
    reason: `Built RFC 9901 SD-JWT revealing ${revealedClaimNames.length}/${allClaimNames.length} claim(s) with kb+jwt holder binding (0 undisclosed leaks).`,
    presentation,
    revealedClaims,
    revealedClaimNames,
    withheldClaimNames,
    sdHash,
    audience,
    nonce,
    wireLeakAudit,
  };
}

export function verifyRfc9901SdJwt(input: {
  presentation: string;
  issuerPublicKeyPem: string;
  expectedAudience: string;
  expectedNonce: string;
  expectedIssuer?: string;
  expectedVct?: string;
  replayRegistry?: Rfc9901ReplayRegistry;
  maxClockSkewSec?: number;
  maxKbAgeSec?: number;
  now?: () => Date;
}): Rfc9901VerificationResult {
  const fail = (errorCode: Rfc9901ErrorCode, reason: string): Rfc9901VerificationResult => ({
    valid: false,
    errorCode,
    reason,
  });

  if (
    typeof input.presentation !== "string" ||
    input.presentation.length === 0 ||
    Buffer.byteLength(input.presentation, "utf8") > RFC9901_MAX_PRESENTATION_BYTES
  ) {
    return fail("SDJWT_MALFORMED", "SD-JWT presentation is missing or exceeds byte limit.");
  }
  if (!input.expectedAudience?.trim()) {
    return fail("SDJWT_KB_AUDIENCE_MISMATCH", "Verifier expectedAudience must be non-empty.");
  }
  if (!input.expectedNonce?.trim()) {
    return fail("SDJWT_KB_NONCE_MISMATCH", "Verifier expectedNonce must be non-empty.");
  }

  const parts = input.presentation.split("~");
  if (parts.length < 2) return fail("SDJWT_MALFORMED", "SD-JWT missing tilde delimiter.");
  const issuerJwt = parts[0] ?? "";
  const kbJwt = parts[parts.length - 1] ?? "";
  const rawDisclosures = parts.slice(1, -1);

  if (rawDisclosures.length > RFC9901_MAX_DISCLOSURES) {
    return fail("SDJWT_MALFORMED", "SD-JWT exceeds maximum disclosure count.");
  }
  if (rawDisclosures.some((d) => !d || !BASE64URL_RE.test(d))) {
    return fail("SDJWT_MALFORMED", "SD-JWT contains an empty or non-base64url disclosure.");
  }
  if (!kbJwt) {
    return fail("SDJWT_MISSING_KEY_BINDING", "RFC 9901 presentation missing mandatory kb+jwt.");
  }

  const jwtSegs = issuerJwt.split(".");
  if (jwtSegs.length !== 3) return fail("SDJWT_MALFORMED", "Issuer JWT must contain 3 segments.");
  const [hdrB64, payB64, sigB64] = jwtSegs as [string, string, string];
  const hdrBuf = decodeBase64UrlStrict(hdrB64);
  const payBuf = decodeBase64UrlStrict(payB64);
  const sigBuf = decodeBase64UrlStrict(sigB64);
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

  const issuerAlg = header["alg"];
  const issuerTyp = header["typ"];
  if (issuerAlg !== "ES256" && issuerAlg !== "EdDSA") {
    return fail("SDJWT_INVALID_HEADER", `Unsupported issuer JWS alg "${String(issuerAlg)}".`);
  }
  if (issuerTyp !== "dc+sd-jwt" && issuerTyp !== "vc+sd-jwt" && issuerTyp !== "sd+jwt") {
    return fail("SDJWT_INVALID_HEADER", `Unsupported SD-JWT typ "${String(issuerTyp)}".`);
  }

  let issuerPubKey: KeyObject;
  try {
    issuerPubKey = createPublicKey(input.issuerPublicKeyPem);
  } catch {
    return fail("SDJWT_INVALID_SIGNATURE", "Invalid issuer public key PEM.");
  }
  if (!verifyJwsSignature(`${hdrB64}.${payB64}`, sigBuf, issuerPubKey, issuerAlg)) {
    return fail("SDJWT_INVALID_SIGNATURE", "Issuer JWT cryptographic signature verification failed.");
  }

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
  const skewSec = Math.max(0, Math.min(60, Math.trunc(input.maxClockSkewSec ?? 15)));
  const iat = payload["iat"];
  const exp = payload["exp"];
  if (
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    !Number.isInteger(iat) ||
    !Number.isInteger(exp) ||
    exp <= iat ||
    exp - iat > RFC9901_MAX_TTL_SECONDS
  ) {
    return fail("SDJWT_INVALID_TIMESTAMPS", "SD-JWT iat/exp timestamps are invalid.");
  }
  if (iat > nowSec + skewSec) return fail("SDJWT_INVALID_TIMESTAMPS", "SD-JWT iat is in the future.");
  if (nowSec >= exp) return fail("SDJWT_EXPIRED", "SD-JWT credential has expired.");

  const iss = typeof payload["iss"] === "string" ? payload["iss"] : "";
  const sub = typeof payload["sub"] === "string" ? payload["sub"] : "";
  const vct = typeof payload["vct"] === "string" ? payload["vct"] : "";
  if (!iss || !sub) return fail("SDJWT_MALFORMED", "SD-JWT missing required iss/sub claims.");
  if (input.expectedIssuer && !constantTimeStringEqual(iss, input.expectedIssuer)) {
    return fail("SDJWT_ISSUER_MISMATCH", "SD-JWT issuer does not match expected issuer.");
  }
  if (input.expectedVct && !constantTimeStringEqual(vct, input.expectedVct)) {
    return fail("SDJWT_VCT_MISMATCH", "SD-JWT vct does not match expected credential type.");
  }

  const disclosedClaims: Record<string, unknown> = {};
  const disclosedClaimNames: string[] = [];
  const usedDigestIndices = new Set<number>();
  const seenNames = new Set<string>();

  for (const discB64 of rawDisclosures) {
    const matchIdx = constantTimeDigestIndex(sha256Base64UrlAscii(discB64), sdDigests);
    if (matchIdx < 0) {
      return fail(
        "SDJWT_DISCLOSURE_DIGEST_MISMATCH",
        "Disclosure digest does not match any issuer-signed _sd digest.",
      );
    }
    if (usedDigestIndices.has(matchIdx)) {
      return fail("SDJWT_INVALID_DISCLOSURE", "Duplicate disclosure presented.");
    }
    usedDigestIndices.add(matchIdx);
    const discBuf = decodeBase64UrlStrict(discB64);
    if (!discBuf) return fail("SDJWT_INVALID_DISCLOSURE", "Disclosure is not canonical base64url.");
    let tuple: unknown;
    try {
      tuple = JSON.parse(discBuf.toString("utf8"));
    } catch {
      return fail("SDJWT_INVALID_DISCLOSURE", "Disclosure is not valid JSON.");
    }
    if (!Array.isArray(tuple) || tuple.length !== 3) {
      return fail("SDJWT_INVALID_DISCLOSURE", "Disclosure must be [salt, claim_name, claim_value].");
    }
    const [salt, claimName, claimValue] = tuple as [unknown, unknown, unknown];
    if (typeof salt !== "string" || salt.length < 16) {
      return fail("SDJWT_INVALID_DISCLOSURE", "Disclosure salt must be >= 16 chars.");
    }
    if (
      typeof claimName !== "string" ||
      claimName.length === 0 ||
      RESERVED_SDJWT_CLAIMS.has(claimName) ||
      claimName.includes("\u0000")
    ) {
      return fail("SDJWT_INVALID_DISCLOSURE", `Disclosure claim name "${String(claimName)}" is invalid.`);
    }
    if (seenNames.has(claimName)) {
      return fail("SDJWT_INVALID_DISCLOSURE", `Duplicate disclosed claim "${claimName}".`);
    }
    seenNames.add(claimName);
    disclosedClaims[claimName] = claimValue;
    disclosedClaimNames.push(claimName);
  }

  const kbSegs = kbJwt.split(".");
  if (kbSegs.length !== 3) {
    return fail("SDJWT_INVALID_KB_HEADER", "KB-JWT must contain 3 compact JWS segments.");
  }
  const [kbHdrB64, kbPayB64, kbSigB64] = kbSegs as [string, string, string];
  const kbHdrBuf = decodeBase64UrlStrict(kbHdrB64);
  const kbPayBuf = decodeBase64UrlStrict(kbPayB64);
  const kbSigBuf = decodeBase64UrlStrict(kbSigB64);
  if (!kbHdrBuf || !kbPayBuf || !kbSigBuf) {
    return fail("SDJWT_INVALID_KB_HEADER", "KB-JWT contains non-canonical base64url segments.");
  }
  let kbHeader: Record<string, unknown>;
  let kbPayload: Record<string, unknown>;
  try {
    kbHeader = JSON.parse(kbHdrBuf.toString("utf8")) as Record<string, unknown>;
    kbPayload = JSON.parse(kbPayBuf.toString("utf8")) as Record<string, unknown>;
  } catch {
    return fail("SDJWT_INVALID_KB_HEADER", "KB-JWT header or payload is invalid JSON.");
  }
  const kbAlg = kbHeader["alg"];
  if ((kbAlg !== "ES256" && kbAlg !== "EdDSA") || kbHeader["typ"] !== "kb+jwt") {
    return fail("SDJWT_INVALID_KB_HEADER", 'KB-JWT must declare typ="kb+jwt" and alg in {ES256, EdDSA}.');
  }

  const cnf = payload["cnf"] as Record<string, unknown> | undefined;
  const cnfJwk = cnf?.["jwk"] as Record<string, unknown> | undefined;
  if (!cnfJwk || typeof cnfJwk !== "object") {
    return fail("SDJWT_INVALID_CNF_KEY", "Issuer SD-JWT missing cnf.jwk holder confirmation key.");
  }
  const holderPubKey = importJwkForAlg(cnfJwk, kbAlg);
  if (!holderPubKey) {
    return fail("SDJWT_INVALID_CNF_KEY", `cnf.jwk does not match valid ${kbAlg} holder public key.`);
  }
  if (!verifyJwsSignature(`${kbHdrB64}.${kbPayB64}`, kbSigBuf, holderPubKey, kbAlg)) {
    return fail("SDJWT_INVALID_KB_SIGNATURE", "KB-JWT holder signature verification failed.");
  }

  const kbAud = typeof kbPayload["aud"] === "string" ? kbPayload["aud"] : "";
  const kbNonce = typeof kbPayload["nonce"] === "string" ? kbPayload["nonce"] : "";
  const kbSdHash = typeof kbPayload["sd_hash"] === "string" ? kbPayload["sd_hash"] : "";
  const kbIat = kbPayload["iat"];

  if (!constantTimeStringEqual(kbAud, input.expectedAudience.trim())) {
    return fail("SDJWT_KB_AUDIENCE_MISMATCH", "KB-JWT aud does not match expected audience.");
  }
  if (!constantTimeStringEqual(kbNonce, input.expectedNonce.trim())) {
    return fail("SDJWT_KB_NONCE_MISMATCH", "KB-JWT nonce does not match verifier challenge nonce.");
  }
  const expectedPrefix = input.presentation.slice(0, input.presentation.length - kbJwt.length);
  const expectedSdHash = sha256Base64UrlAscii(expectedPrefix);
  if (!constantTimeStringEqual(kbSdHash, expectedSdHash)) {
    return fail(
      "SDJWT_SD_HASH_MISMATCH",
      "KB-JWT sd_hash mismatch: disclosures were tampered, stripped, added, or reordered.",
    );
  }
  const maxKbAgeSec = Math.max(10, Math.min(900, Math.trunc(input.maxKbAgeSec ?? 300)));
  if (
    typeof kbIat !== "number" ||
    !Number.isInteger(kbIat) ||
    kbIat > nowSec + skewSec ||
    nowSec - kbIat > maxKbAgeSec
  ) {
    return fail("SDJWT_KB_EXPIRED", "KB-JWT iat timestamp is expired or invalid.");
  }
  if (input.replayRegistry) {
    input.replayRegistry.pruneExpired(nowSec);
    if (!input.replayRegistry.consume(kbAud, kbNonce, exp)) {
      return fail("SDJWT_NONCE_REPLAYED", "KB-JWT nonce has already been redeemed (replay blocked).");
    }
  }

  return {
    valid: true,
    reason: `Verified RFC 9901 SD-JWT (${issuerAlg}/${kbAlg}) with ${disclosedClaimNames.length} selectively disclosed claim(s).`,
    typ: issuerTyp,
    alg: issuerAlg,
    issuer: iss,
    subject: sub,
    vct,
    audience: kbAud,
    nonce: kbNonce,
    sdHash: expectedSdHash,
    claims: disclosedClaims,
    disclosedClaimNames,
    hiddenDigestCount: Math.max(0, sdDigests.length - rawDisclosures.length),
    issuedAt: iat,
    expiresAt: exp,
  };
}
