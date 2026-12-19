import {
  constants as cryptoConstants,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";

/**
 * RFC 8949 CBOR, RFC 9052 COSE_Key, W3C WebAuthn L3 `authenticatorData` parser,
 * `prf` HKDF-SHA256 KEK derivation, and real `node:crypto` Virtual CTAP2 authenticator
 * (`src/core/webAuthnCborCose.ts`).
 */

export const DEFAULT_WEBAUTHN_RP_ID = "astra-navi.local" as const;

export const AUTH_DATA_FLAG_UP = 0x01 as const;
export const AUTH_DATA_FLAG_UV = 0x04 as const;
export const AUTH_DATA_FLAG_BE = 0x08 as const;
export const AUTH_DATA_FLAG_BS = 0x10 as const;
export const AUTH_DATA_FLAG_AT = 0x40 as const;
export const AUTH_DATA_FLAG_ED = 0x80 as const;

export const COSE_ALG_ES256 = -7 as const;
export const COSE_ALG_EDDSA = -8 as const;
export const COSE_ALG_RS256 = -257 as const;

export type SupportedCoseAlg =
  | typeof COSE_ALG_ES256
  | typeof COSE_ALG_EDDSA
  | typeof COSE_ALG_RS256;

export type WebAuthnPrfPurpose =
  | "vault-unlock"
  | "approval-elevation"
  | "voice-elevation"
  | "sdjwt-holder-binding";

export interface WebAuthnChallengeDescriptor {
  readonly challengeId: string;
  readonly challengeB64u: string;
  readonly rpId: string;
  readonly expectedOrigin: string;
  readonly prfSaltB64u?: string;
}

export interface WebAuthnRegistrationPayload {
  readonly challengeId: string;
  readonly label: string;
  readonly transport?: "platform_tpm" | "platform_enclave" | "usb_fido2" | "virtual_ctap2";
  readonly clientDataJSONB64u: string;
  readonly authenticatorDataB64u: string;
  readonly prfSupported?: boolean;
}

export interface WebAuthnAssertionPayload {
  readonly challengeId: string;
  readonly credentialIdB64u: string;
  readonly clientDataJSONB64u: string;
  readonly authenticatorDataB64u: string;
  readonly signatureB64u: string;
  readonly prfOutputFirstB64u?: string;
}

export interface ParsedAuthenticatorData {
  readonly rpIdHash: Buffer;
  readonly flags: number;
  readonly userPresent: boolean;
  readonly userVerified: boolean;
  readonly hasAttestedCredentialData: boolean;
  readonly hasExtensions: boolean;
  readonly signCount: number;
  readonly attestedCredentialData?: {
    readonly aaguidHex: string;
    readonly credentialIdB64u: string;
    readonly coseAlg: SupportedCoseAlg;
    readonly publicKeyPem: string;
    readonly publicKeyCoseB64u: string;
  };
}

export type CborValue = number | string | Buffer | CborValue[] | Map<number | string, CborValue>;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_CBOR_DEPTH = 6;
const MAX_CBOR_ITEMS = 64;

export function decodeBase64UrlStrict(input: string): Buffer | null {
  if (typeof input !== "string" || input.length === 0 || !BASE64URL_RE.test(input)) {
    return null;
  }
  try {
    const buf = Buffer.from(input, "base64url");
    if (buf.toString("base64url") !== input) return null;
    return buf;
  } catch {
    return null;
  }
}

export function sha256Bytes(data: string | Buffer): Buffer {
  return createHash("sha256").update(data).digest();
}

function encodeCborHead(majorType: number, value: number): Buffer {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid CBOR head integer: ${value}`);
  }
  const major = majorType << 5;
  if (value < 24) return Buffer.from([major | value]);
  if (value <= 0xff) return Buffer.from([major | 24, value]);
  if (value <= 0xffff) {
    const out = Buffer.alloc(3);
    out[0] = major | 25;
    out.writeUInt16BE(value, 1);
    return out;
  }
  if (value <= 0xffff_ffff) {
    const out = Buffer.alloc(5);
    out[0] = major | 26;
    out.writeUInt32BE(value, 1);
    return out;
  }
  throw new Error(`CBOR integer exceeds uint32 bound: ${value}`);
}

export function encodeCbor(value: CborValue): Buffer {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new Error("CBOR non-integer number unsupported.");
    return value >= 0 ? encodeCborHead(0, value) : encodeCborHead(1, -1 - value);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([encodeCborHead(2, value.length), value]);
  }
  if (typeof value === "string") {
    const utf8 = Buffer.from(value, "utf8");
    return Buffer.concat([encodeCborHead(3, utf8.length), utf8]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([encodeCborHead(4, value.length), ...value.map((item) => encodeCbor(item))]);
  }
  if (value instanceof Map) {
    const parts: Buffer[] = [encodeCborHead(5, value.size)];
    for (const [k, v] of value.entries()) parts.push(encodeCbor(k), encodeCbor(v));
    return Buffer.concat(parts);
  }
  throw new Error("Unsupported CBOR value type.");
}

function readCborArg(buf: Buffer, offset: number, addInfo: number): { value: number; next: number } {
  if (addInfo < 24) return { value: addInfo, next: offset };
  if (addInfo === 24) {
    if (offset + 1 > buf.length) throw new Error("Truncated CBOR uint8.");
    return { value: buf.readUInt8(offset), next: offset + 1 };
  }
  if (addInfo === 25) {
    if (offset + 2 > buf.length) throw new Error("Truncated CBOR uint16.");
    return { value: buf.readUInt16BE(offset), next: offset + 2 };
  }
  if (addInfo === 26) {
    if (offset + 4 > buf.length) throw new Error("Truncated CBOR uint32.");
    return { value: buf.readUInt32BE(offset), next: offset + 4 };
  }
  throw new Error(`Unsupported CBOR additional info: ${addInfo}`);
}

export function decodeCborItem(
  buf: Buffer,
  startOffset = 0,
  depth = 0,
): { value: CborValue; nextOffset: number } {
  if (depth > MAX_CBOR_DEPTH) throw new Error("CBOR nesting depth exceeded.");
  if (startOffset >= buf.length) throw new Error("Unexpected end of CBOR input.");
  const initial = buf.readUInt8(startOffset);
  const major = initial >> 5;
  const addInfo = initial & 0x1f;
  const { value: arg, next } = readCborArg(buf, startOffset + 1, addInfo);

  if (major === 0) return { value: arg, nextOffset: next };
  if (major === 1) return { value: -1 - arg, nextOffset: next };
  if (major === 2) {
    if (next + arg > buf.length) throw new Error("Truncated CBOR byte string.");
    return { value: Buffer.from(buf.subarray(next, next + arg)), nextOffset: next + arg };
  }
  if (major === 3) {
    if (next + arg > buf.length) throw new Error("Truncated CBOR text string.");
    return { value: buf.subarray(next, next + arg).toString("utf8"), nextOffset: next + arg };
  }
  if (major === 4) {
    if (arg > MAX_CBOR_ITEMS) throw new Error("CBOR array exceeds item limit.");
    const arr: CborValue[] = [];
    let cursor = next;
    for (let i = 0; i < arg; i += 1) {
      const item = decodeCborItem(buf, cursor, depth + 1);
      arr.push(item.value);
      cursor = item.nextOffset;
    }
    return { value: arr, nextOffset: cursor };
  }
  if (major === 5) {
    if (arg > MAX_CBOR_ITEMS) throw new Error("CBOR map exceeds item limit.");
    const map = new Map<number | string, CborValue>();
    let cursor = next;
    for (let i = 0; i < arg; i += 1) {
      const k = decodeCborItem(buf, cursor, depth + 1);
      if (typeof k.value !== "number" && typeof k.value !== "string") {
        throw new Error("CBOR map key must be integer or text.");
      }
      const v = decodeCborItem(buf, k.nextOffset, depth + 1);
      map.set(k.value, v.value);
      cursor = v.nextOffset;
    }
    return { value: map, nextOffset: cursor };
  }
  throw new Error(`Unsupported CBOR major type: ${major}`);
}

export function publicKeyPemToCoseKeyBuffer(publicKeyPem: string, alg: SupportedCoseAlg): Buffer {
  const pubKey = createPublicKey(publicKeyPem);
  const jwk = pubKey.export({ format: "jwk" }) as Record<string, unknown>;
  const map = new Map<number | string, CborValue>();

  if (alg === COSE_ALG_ES256) {
    if (
      jwk["kty"] !== "EC" ||
      jwk["crv"] !== "P-256" ||
      typeof jwk["x"] !== "string" ||
      typeof jwk["y"] !== "string"
    ) {
      throw new Error("ES256 COSE_Key requires EC P-256 public key.");
    }
    const x = decodeBase64UrlStrict(jwk["x"]);
    const y = decodeBase64UrlStrict(jwk["y"]);
    if (!x || !y || x.length !== 32 || y.length !== 32) {
      throw new Error("Invalid P-256 coordinate length.");
    }
    map.set(1, 2);
    map.set(3, COSE_ALG_ES256);
    map.set(-1, 1);
    map.set(-2, x);
    map.set(-3, y);
    return encodeCbor(map);
  }

  if (alg === COSE_ALG_EDDSA) {
    if (jwk["kty"] !== "OKP" || jwk["crv"] !== "Ed25519" || typeof jwk["x"] !== "string") {
      throw new Error("EdDSA COSE_Key requires Ed25519 public key.");
    }
    const x = decodeBase64UrlStrict(jwk["x"]);
    if (!x || x.length !== 32) throw new Error("Invalid Ed25519 public key length.");
    map.set(1, 1);
    map.set(3, COSE_ALG_EDDSA);
    map.set(-1, 6);
    map.set(-2, x);
    return encodeCbor(map);
  }

  if (alg === COSE_ALG_RS256) {
    if (jwk["kty"] !== "RSA" || typeof jwk["n"] !== "string" || typeof jwk["e"] !== "string") {
      throw new Error("RS256 COSE_Key requires RSA public key.");
    }
    const n = decodeBase64UrlStrict(jwk["n"]);
    const e = decodeBase64UrlStrict(jwk["e"]);
    if (!n || !e || n.length < 256) {
      throw new Error("RS256 key modulus must be >= 2048 bits.");
    }
    map.set(1, 3);
    map.set(3, COSE_ALG_RS256);
    map.set(-1, n);
    map.set(-2, e);
    return encodeCbor(map);
  }

  throw new Error(`Unsupported COSE algorithm: ${String(alg)}`);
}

export function coseKeyMapToPublicKey(coseMap: Map<number | string, CborValue>): {
  alg: SupportedCoseAlg;
  publicKey: KeyObject;
  publicKeyPem: string;
} {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  if (alg === COSE_ALG_ES256 && kty === 2) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error("Malformed ES256 COSE_Key.");
    }
    const publicKey = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: x.toString("base64url"), y: y.toString("base64url") },
      format: "jwk",
    });
    return {
      alg: COSE_ALG_ES256,
      publicKey,
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
  }

  if (alg === COSE_ALG_EDDSA && kty === 1) {
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    if (crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) {
      throw new Error("Malformed Ed25519 COSE_Key.");
    }
    const publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: x.toString("base64url") },
      format: "jwk",
    });
    return {
      alg: COSE_ALG_EDDSA,
      publicKey,
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
  }

  if (alg === COSE_ALG_RS256 && kty === 3) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) {
      throw new Error("Malformed RS256 COSE_Key (modulus must be >= 2048 bits).");
    }
    const publicKey = createPublicKey({
      key: { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") },
      format: "jwk",
    });
    return {
      alg: COSE_ALG_RS256,
      publicKey,
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
  }

  throw new Error(`Unsupported COSE_Key (kty=${String(kty)}, alg=${String(alg)}).`);
}

export function parseAuthenticatorData(raw: Buffer): ParsedAuthenticatorData {
  if (raw.length < 37) throw new Error("authenticatorData must be at least 37 bytes.");
  const rpIdHash = Buffer.from(raw.subarray(0, 32));
  const flags = raw.readUInt8(32);
  const signCount = raw.readUInt32BE(33);
  const userPresent = (flags & AUTH_DATA_FLAG_UP) !== 0;
  const userVerified = (flags & AUTH_DATA_FLAG_UV) !== 0;
  const hasAttestedCredentialData = (flags & AUTH_DATA_FLAG_AT) !== 0;
  const hasExtensions = (flags & AUTH_DATA_FLAG_ED) !== 0;

  let cursor = 37;
  let attestedCredentialData: ParsedAuthenticatorData["attestedCredentialData"];

  if (hasAttestedCredentialData) {
    if (cursor + 18 > raw.length) throw new Error("Truncated attestedCredentialData header.");
    const aaguidHex = raw.subarray(cursor, cursor + 16).toString("hex");
    cursor += 16;
    const credIdLen = raw.readUInt16BE(cursor);
    cursor += 2;
    if (credIdLen < 8 || credIdLen > 1024 || cursor + credIdLen > raw.length) {
      throw new Error(`Invalid credentialId length: ${credIdLen}.`);
    }
    const credIdBuf = raw.subarray(cursor, cursor + credIdLen);
    cursor += credIdLen;

    const coseStart = cursor;
    const decoded = decodeCborItem(raw, coseStart, 0);
    if (!(decoded.value instanceof Map)) {
      throw new Error("COSE public key in attestedCredentialData must be a CBOR map.");
    }
    const { alg, publicKeyPem } = coseKeyMapToPublicKey(decoded.value);
    const coseBytes = raw.subarray(coseStart, decoded.nextOffset);
    cursor = decoded.nextOffset;

    attestedCredentialData = {
      aaguidHex,
      credentialIdB64u: credIdBuf.toString("base64url"),
      coseAlg: alg,
      publicKeyPem,
      publicKeyCoseB64u: coseBytes.toString("base64url"),
    };
  }

  if (hasExtensions) {
    if (cursor >= raw.length) throw new Error("ED flag set but extension CBOR data missing.");
    cursor = decodeCborItem(raw, cursor, 0).nextOffset;
  }

  if (cursor !== raw.length) {
    throw new Error(`Unexpected trailing bytes (${raw.length - cursor}) in authenticatorData.`);
  }

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    hasAttestedCredentialData,
    hasExtensions,
    signCount,
    ...(attestedCredentialData ? { attestedCredentialData } : {}),
  };
}

export function buildWebAuthnPrfSalt(purpose: WebAuthnPrfPurpose, contextId: string): Buffer {
  const cleanCtx = contextId.trim();
  if (!cleanCtx || cleanCtx.includes("\u0000")) {
    throw new Error("WebAuthn PRF contextId must be non-empty without NUL bytes.");
  }
  return sha256Bytes(`astra-navi:webauthn-prf-salt-v1:${purpose}:${cleanCtx}`);
}

export function deriveKeyFromWebAuthnPrf(input: {
  prfOutputBytes: Buffer;
  purpose: WebAuthnPrfPurpose;
  contextId: string;
  credentialIdB64u: string;
  rpId?: string;
}): {
  derivedKey: Buffer;
  keyFingerprintSha256: string;
} {
  if (!Buffer.isBuffer(input.prfOutputBytes) || input.prfOutputBytes.length !== 32) {
    throw new Error("WebAuthn PRF output must be exactly 32 bytes.");
  }
  const rpId = input.rpId?.trim() || DEFAULT_WEBAUTHN_RP_ID;
  const ikmCopy = Buffer.from(input.prfOutputBytes);
  const saltBuf = buildWebAuthnPrfSalt(input.purpose, input.contextId);
  const infoBuf = Buffer.from(
    `astra-navi:webauthn-prf-kek-v1:${rpId}:${input.purpose}:${input.credentialIdB64u}`,
    "utf8",
  );
  try {
    const derivedKey = Buffer.from(hkdfSync("sha256", ikmCopy, saltBuf, infoBuf, 32));
    const keyFingerprintSha256 = sha256Bytes(derivedKey).toString("hex");
    return { derivedKey, keyFingerprintSha256 };
  } finally {
    ikmCopy.fill(0);
    saltBuf.fill(0);
    infoBuf.fill(0);
  }
}

export interface VirtualCtap2Options {
  readonly alg?: SupportedCoseAlg;
  readonly label?: string;
  readonly aaguidHex?: string;
  readonly initialSignCount?: number;
  readonly prfSupported?: boolean;
  readonly prfSecretSeed?: Buffer;
}

/**
 * Genuine `node:crypto` CTAP2 / WebAuthn L3 virtual cryptographic authenticator for live
 * cryptographic verification, adversarial replay/relay/UV=0/clone testing, and Workbench self-test.
 */
export class VirtualCtap2Authenticator {
  readonly alg: SupportedCoseAlg;
  readonly label: string;
  readonly aaguidHex: string;
  readonly credentialIdB64u: string;
  readonly prfSupported: boolean;
  readonly publicKeyPem: string;
  private readonly privateKeyPem: string;
  private readonly prfMasterSecret: Buffer;
  private signCount: number;

  constructor(options: VirtualCtap2Options = {}) {
    this.alg = options.alg ?? COSE_ALG_ES256;
    this.label = options.label?.trim() || "Virtual CTAP2 Cryptographic Authenticator";
    this.aaguidHex =
      options.aaguidHex && /^[0-9a-f]{32}$/.test(options.aaguidHex)
        ? options.aaguidHex
        : "a57a000800004000800000000000f802";
    this.credentialIdB64u = randomBytes(32).toString("base64url");
    this.prfSupported = options.prfSupported !== false;
    this.prfMasterSecret = options.prfSecretSeed
      ? Buffer.from(options.prfSecretSeed)
      : randomBytes(32);
    this.signCount = Math.max(0, Math.trunc(options.initialSignCount ?? 1));

    if (this.alg === COSE_ALG_ES256) {
      const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
      this.publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
      this.privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    } else if (this.alg === COSE_ALG_EDDSA) {
      const pair = generateKeyPairSync("ed25519");
      this.publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
      this.privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    } else {
      const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
      this.publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
      this.privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    }
  }

  get currentSignCount(): number {
    return this.signCount;
  }

  createRegistration(input: {
    challenge: WebAuthnChallengeDescriptor;
    label?: string;
    overrideOrigin?: string;
    overrideRpId?: string;
    overrideFlags?: number;
    overrideType?: string;
    crossOrigin?: boolean;
  }): WebAuthnRegistrationPayload {
    const rpId = input.overrideRpId ?? input.challenge.rpId;
    const origin = input.overrideOrigin ?? input.challenge.expectedOrigin;
    const flags =
      input.overrideFlags ?? (AUTH_DATA_FLAG_UP | AUTH_DATA_FLAG_UV | AUTH_DATA_FLAG_AT);

    const rpIdHash = sha256Bytes(rpId);
    const headerBuf = Buffer.alloc(5);
    headerBuf.writeUInt8(flags, 0);
    headerBuf.writeUInt32BE(this.signCount, 1);

    const aaguidBuf = Buffer.from(this.aaguidHex, "hex");
    const credIdBuf = Buffer.from(this.credentialIdB64u, "base64url");
    const credIdLenBuf = Buffer.alloc(2);
    credIdLenBuf.writeUInt16BE(credIdBuf.length, 0);
    const coseKeyBuf = publicKeyPemToCoseKeyBuffer(this.publicKeyPem, this.alg);

    const authData = Buffer.concat([rpIdHash, headerBuf, aaguidBuf, credIdLenBuf, credIdBuf, coseKeyBuf]);
    const clientData = JSON.stringify({
      type: input.overrideType ?? "webauthn.create",
      challenge: input.challenge.challengeB64u,
      origin,
      crossOrigin: input.crossOrigin === true,
    });

    return {
      challengeId: input.challenge.challengeId,
      label: input.label?.trim() || this.label,
      transport: "virtual_ctap2",
      clientDataJSONB64u: Buffer.from(clientData, "utf8").toString("base64url"),
      authenticatorDataB64u: authData.toString("base64url"),
      prfSupported: this.prfSupported,
    };
  }

  createAssertion(input: {
    challenge: WebAuthnChallengeDescriptor;
    overrideOrigin?: string;
    overrideRpId?: string;
    overrideFlags?: number;
    overrideSignCount?: number;
    overrideType?: string;
    crossOrigin?: boolean;
    includePrf?: boolean;
  }): WebAuthnAssertionPayload {
    const rpId = input.overrideRpId ?? input.challenge.rpId;
    const origin = input.overrideOrigin ?? input.challenge.expectedOrigin;
    const flags = input.overrideFlags ?? (AUTH_DATA_FLAG_UP | AUTH_DATA_FLAG_UV);
    const nextCount =
      input.overrideSignCount !== undefined ? input.overrideSignCount : this.signCount + 1;
    if (input.overrideSignCount === undefined) this.signCount = nextCount;

    const rpIdHash = sha256Bytes(rpId);
    const tail = Buffer.alloc(5);
    tail.writeUInt8(flags, 0);
    tail.writeUInt32BE(nextCount >>> 0, 1);
    const authData = Buffer.concat([rpIdHash, tail]);

    const clientDataStr = JSON.stringify({
      type: input.overrideType ?? "webauthn.get",
      challenge: input.challenge.challengeB64u,
      origin,
      crossOrigin: input.crossOrigin === true,
    });
    const clientDataBuf = Buffer.from(clientDataStr, "utf8");
    const signedPayload = Buffer.concat([authData, sha256Bytes(clientDataBuf)]);

    const privKey = createPrivateKey(this.privateKeyPem);
    let sigBuf: Buffer;
    if (this.alg === COSE_ALG_ES256) {
      sigBuf = cryptoSign("sha256", signedPayload, { key: privKey, dsaEncoding: "der" });
    } else if (this.alg === COSE_ALG_EDDSA) {
      sigBuf = cryptoSign(null, signedPayload, privKey);
    } else {
      sigBuf = cryptoSign("sha256", signedPayload, {
        key: privKey,
        padding: cryptoConstants.RSA_PKCS1_PADDING,
      });
    }

    let prfOutputFirstB64u: string | undefined;
    if (input.includePrf !== false && this.prfSupported && input.challenge.prfSaltB64u) {
      const salt = decodeBase64UrlStrict(input.challenge.prfSaltB64u);
      if (salt) {
        const prfRaw = createHmac("sha256", this.prfMasterSecret)
          .update(Buffer.from(this.credentialIdB64u, "base64url"))
          .update(salt)
          .digest();
        prfOutputFirstB64u = prfRaw.toString("base64url");
        prfRaw.fill(0);
      }
    }

    return {
      challengeId: input.challenge.challengeId,
      credentialIdB64u: this.credentialIdB64u,
      clientDataJSONB64u: clientDataBuf.toString("base64url"),
      authenticatorDataB64u: authData.toString("base64url"),
      signatureB64u: sigBuf.toString("base64url"),
      ...(prfOutputFirstB64u ? { prfOutputFirstB64u } : {}),
    };
  }
}
