import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { SLIP39_WORD_TO_INDEX, SLIP39_WORDLIST } from "./slip39Wordlist.ts";

/**
 * Phase v8.0 Track 1 — Spec-Compliant Two-Level SLIP-0039 Recovery (`src/core/slip39Recovery.ts`).
 *
 * Implements SatoshiLabs SLIP-0039 (Shamir's Secret-Sharing for Mnemonic Codes) with zero
 * external dependencies using Node.js `node:crypto`:
 * - Official 1,024-word English wordlist (`SLIP39_WORDLIST`, 10 bits/word, unique 4-char prefixes)
 * - RS1024 Reed-Solomon checksum over GF(1024) (`"shamir"` / `"shamir_extendable"`) detecting any
 *   <= 3 word errors deterministically (< 1e-9 false-positive probability for > 3 errors)
 * - Byte-wise Lagrange interpolation over GF(256) modulo Rijndael polynomial x^8 + x^4 + x^3 + x + 1
 * - Digest share at x = 254 (`HMAC-SHA256(R, S)[0..4] || R`) and secret at x = 255
 * - 4-round Luby-Rackoff Feistel PRP with PBKDF2-HMAC-SHA256 (`2500 << iterationExponent` rounds/step)
 * - Full two-level threshold sharing: Group Threshold T_G (1..16) + Per-Group Member Thresholds T_{M,i}
 * - Zero cloud key escrow: operates strictly in volatile RAM and zeroes sensitive buffers on exit.
 */

export const SLIP39_MIN_SECRET_BYTES = 16; // 128 bits
export const SLIP39_MAX_SECRET_BYTES = 64; // 512 bits
export const SLIP39_MAX_GROUPS = 16;
export const SLIP39_MAX_MEMBERS = 16;
export const SLIP39_METADATA_WORDS = 4;
export const SLIP39_CHECKSUM_WORDS = 3;
export const SLIP39_MIN_MNEMONIC_WORDS = 20;
export const SLIP39_SECRET_INDEX = 255;
export const SLIP39_DIGEST_INDEX = 254;
export const SLIP39_BASE_ITERATION_COUNT = 10_000;
export const SLIP39_FEISTEL_ROUNDS = 4;

const RS1024_CUSTOMIZATION_ORIG = "shamir";
const RS1024_CUSTOMIZATION_EXTENDABLE = "shamir_extendable";
const RS1024_GEN: readonly number[] = [
  0x00e0e040,
  0x01c1c080,
  0x03838100,
  0x07070200,
  0x0e0e0009,
  0x1c0c2412,
  0x38086c24,
  0x3090fc48,
  0x21b1f890,
  0x03f3f120,
];

export type Slip39ErrorCode =
  | "INVALID_SECRET"
  | "INVALID_PARAMETERS"
  | "INVALID_PASSPHRASE"
  | "INVALID_MNEMONIC"
  | "INVALID_CHECKSUM"
  | "INVALID_PADDING"
  | "MISMATCHED_SHARES"
  | "DUPLICATE_SHARE_INDEX"
  | "INSUFFICIENT_GROUPS"
  | "INSUFFICIENT_MEMBERS"
  | "INVALID_DIGEST";

export class Slip39Error extends Error {
  readonly code: Slip39ErrorCode;

  constructor(code: Slip39ErrorCode, message: string) {
    super(message);
    this.name = "Slip39Error";
    this.code = code;
  }
}

// ─── GF(256) Arithmetic (Rijndael polynomial x^8 + x^4 + x^3 + x + 1 = 0x11b) ──

const GF256_EXP = new Uint8Array(512);
const GF256_LOG = new Uint8Array(256);

(function initGf256Tables(): void {
  let poly = 1;
  for (let i = 0; i < 255; i += 1) {
    GF256_EXP[i] = poly;
    GF256_EXP[i + 255] = poly;
    GF256_LOG[poly] = i;
    // Multiply by primitive generator 3 (x + 1) modulo 0x11b
    const doubled = ((poly << 1) ^ (poly & 0x80 ? 0x1b : 0)) & 0xff;
    poly = doubled ^ poly;
  }
  GF256_EXP[510] = GF256_EXP[0] ?? 1;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF256_EXP[(GF256_LOG[a] ?? 0) + (GF256_LOG[b] ?? 0)] ?? 0;
}

function gfDiv(a: number, b: number): number {
  if (b === 0) throw new Slip39Error("DUPLICATE_SHARE_INDEX", "GF(256) division by zero (duplicate x coordinate).");
  if (a === 0) return 0;
  return GF256_EXP[(GF256_LOG[a] ?? 0) + 255 - (GF256_LOG[b] ?? 0)] ?? 0;
}

/**
 * Byte-wise Lagrange polynomial interpolation over GF(256).
 * Evaluates the unique polynomial of degree < shares.length at coordinate `targetX`.
 */
export function gf256Interpolate(
  targetX: number,
  shares: ReadonlyArray<readonly [x: number, y: Uint8Array]>,
): Buffer {
  const firstShare = shares[0];
  if (!firstShare) {
    throw new Slip39Error("INVALID_PARAMETERS", "Cannot interpolate an empty share set.");
  }
  const len = firstShare[1].length;
  const xCoords = new Set<number>();
  for (const [x, y] of shares) {
    if (y.length !== len) {
      throw new Slip39Error("MISMATCHED_SHARES", "All shares must have identical byte length.");
    }
    if (xCoords.has(x)) {
      throw new Slip39Error("DUPLICATE_SHARE_INDEX", `Duplicate share index ${x}.`);
    }
    xCoords.add(x);
    if (x === targetX) {
      return Buffer.from(y);
    }
  }

  const out = Buffer.alloc(len);
  for (let i = 0; i < shares.length; i += 1) {
    const shareI = shares[i];
    if (!shareI) continue;
    const [xi, yi] = shareI;
    let basis = 1;
    for (let j = 0; j < shares.length; j += 1) {
      if (i === j) continue;
      const shareJ = shares[j];
      if (!shareJ) continue;
      const xj = shareJ[0];
      basis = gfMul(basis, gfDiv(targetX ^ xj, xi ^ xj));
    }
    if (basis === 0) continue;
    const logBasis = GF256_LOG[basis] ?? 0;
    for (let k = 0; k < len; k += 1) {
      const yByte = yi[k] ?? 0;
      if (yByte !== 0) {
        out[k] = (out[k] ?? 0) ^ (GF256_EXP[(GF256_LOG[yByte] ?? 0) + logBasis] ?? 0);
      }
    }
  }
  return out;
}

// ─── RS1024 Checksum ──────────────────────────────────────────────────────────

function rs1024Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 20;
    chk = (((chk & 0xfffff) << 10) ^ v) >>> 0;
    for (let i = 0; i < 10; i += 1) {
      if (((b >>> i) & 1) !== 0) {
        chk = (chk ^ (RS1024_GEN[i] ?? 0)) >>> 0;
      }
    }
  }
  return chk;
}

function customizationValues(extendable: boolean): number[] {
  const cs = extendable ? RS1024_CUSTOMIZATION_EXTENDABLE : RS1024_CUSTOMIZATION_ORIG;
  const out: number[] = [];
  for (let i = 0; i < cs.length; i += 1) {
    out.push(cs.charCodeAt(i));
  }
  return out;
}

export function createRs1024Checksum(dataWords: readonly number[], extendable: boolean): [number, number, number] {
  const values = [...customizationValues(extendable), ...dataWords, 0, 0, 0];
  const polymod = (rs1024Polymod(values) ^ 1) >>> 0;
  return [(polymod >>> 20) & 0x3ff, (polymod >>> 10) & 0x3ff, polymod & 0x3ff];
}

export function verifyRs1024Checksum(allWords: readonly number[], extendable: boolean): boolean {
  const values = [...customizationValues(extendable), ...allWords];
  return rs1024Polymod(values) === 1;
}

// ─── 4-Round Luby-Rackoff Feistel Master Secret Cipher ───────────────────────

function assertValidPassphrase(passphrase: string): Buffer {
  for (let i = 0; i < passphrase.length; i += 1) {
    const code = passphrase.charCodeAt(i);
    if (code < 32 || code > 126) {
      throw new Slip39Error(
        "INVALID_PASSPHRASE",
        "SLIP-0039 passphrase may contain only printable ASCII characters (0x20..0x7E).",
      );
    }
  }
  return Buffer.from(passphrase, "ascii");
}

function feistelRound(
  round: number,
  passphraseBuf: Buffer,
  iterationExponent: number,
  saltPrefix: Buffer,
  rightHalf: Buffer,
): Buffer {
  const password = Buffer.allocUnsafe(1 + passphraseBuf.length);
  password[0] = round & 0xff;
  passphraseBuf.copy(password, 1);
  const salt = Buffer.concat([saltPrefix, rightHalf]);
  const iterations = (SLIP39_BASE_ITERATION_COUNT / SLIP39_FEISTEL_ROUNDS) << iterationExponent;
  try {
    return pbkdf2Sync(password, salt, iterations, rightHalf.length, "sha256");
  } finally {
    password.fill(0);
    salt.fill(0);
  }
}

function buildFeistelSaltPrefix(identifier: number, extendable: boolean): Buffer {
  if (extendable) return Buffer.alloc(0);
  const prefix = Buffer.allocUnsafe(RS1024_CUSTOMIZATION_ORIG.length + 2);
  prefix.write(RS1024_CUSTOMIZATION_ORIG, 0, "ascii");
  prefix.writeUInt16BE(identifier & 0x7fff, RS1024_CUSTOMIZATION_ORIG.length);
  return prefix;
}

function feistelCrypt(
  input: Uint8Array,
  passphrase: string,
  iterationExponent: number,
  identifier: number,
  extendable: boolean,
  decrypt: boolean,
): Buffer {
  const halfLen = input.length / 2;
  const passBuf = assertValidPassphrase(passphrase);
  const saltPrefix = buildFeistelSaltPrefix(identifier, extendable);
  let left = Buffer.from(input.subarray(0, halfLen));
  let right = Buffer.from(input.subarray(halfLen));
  const rounds = decrypt ? [3, 2, 1, 0] : [0, 1, 2, 3];
  try {
    for (const round of rounds) {
      const f = feistelRound(round, passBuf, iterationExponent, saltPrefix, right);
      const nextRight = Buffer.allocUnsafe(halfLen);
      for (let i = 0; i < halfLen; i += 1) {
        nextRight[i] = (left[i] ?? 0) ^ (f[i] ?? 0);
      }
      f.fill(0);
      left.fill(0);
      left = right;
      right = nextRight;
    }
    return Buffer.concat([right, left]);
  } finally {
    passBuf.fill(0);
    saltPrefix.fill(0);
    left.fill(0);
    right.fill(0);
  }
}

// ─── Single-Level Shamir Split & Recover with Digest Verification ─────────────

function createDigestShare(randomPart: Buffer, secret: Uint8Array): Buffer {
  const hmac = createHmac("sha256", randomPart).update(secret).digest();
  return Buffer.concat([hmac.subarray(0, 4), randomPart]);
}

function splitSecretLevel(threshold: number, shareCount: number, secret: Uint8Array): Buffer[] {
  if (threshold < 1 || threshold > shareCount || shareCount > SLIP39_MAX_MEMBERS) {
    throw new Slip39Error(
      "INVALID_PARAMETERS",
      `Invalid Shamir threshold/count (${threshold}-of-${shareCount}); must satisfy 1 <= T <= N <= 16.`,
    );
  }
  if (threshold === 1) {
    return Array.from({ length: shareCount }, () => Buffer.from(secret));
  }

  const n = secret.length;
  const randomDigestTail = randomBytes(n - 4);
  const digestShare = createDigestShare(randomDigestTail, secret);
  const randomShares: Buffer[] = [];
  for (let i = 0; i < threshold - 2; i += 1) {
    randomShares.push(randomBytes(n));
  }

  const basePoints: Array<readonly [number, Uint8Array]> = [
    ...randomShares.map((buf, idx) => [idx, buf] as const),
    [SLIP39_DIGEST_INDEX, digestShare] as const,
    [SLIP39_SECRET_INDEX, secret] as const,
  ];

  const shares: Buffer[] = [...randomShares];
  for (let i = threshold - 2; i < shareCount; i += 1) {
    shares.push(gf256Interpolate(i, basePoints));
  }
  randomDigestTail.fill(0);
  digestShare.fill(0);
  return shares;
}

function recoverSecretLevel(
  threshold: number,
  shares: ReadonlyArray<readonly [number, Uint8Array]>,
): Buffer {
  if (threshold === 1) {
    const first = shares[0];
    if (!first) {
      throw new Slip39Error("INSUFFICIENT_MEMBERS", "At least 1 share is required for threshold 1.");
    }
    return Buffer.from(first[1]);
  }
  if (shares.length < threshold) {
    throw new Slip39Error(
      "INSUFFICIENT_MEMBERS",
      `Insufficient shares: provided ${shares.length}, threshold requires ${threshold}.`,
    );
  }
  const secret = gf256Interpolate(SLIP39_SECRET_INDEX, shares);
  const digest = gf256Interpolate(SLIP39_DIGEST_INDEX, shares);
  const expected = createDigestShare(digest.subarray(4), secret);
  const digestValid = timingSafeEqual(digest.subarray(0, 4), expected.subarray(0, 4));
  digest.fill(0);
  expected.fill(0);
  if (!digestValid) {
    secret.fill(0);
    throw new Slip39Error(
      "INVALID_DIGEST",
      "Invalid SLIP-0039 share digest: shares are inconsistent, tampered, or from an invalid threshold combination.",
    );
  }
  return secret;
}

// ─── Bit Packing / Unpacking (10-bit words, big-endian) ───────────────────────

function bytesToTenBitWords(bytes: Uint8Array): number[] {
  const bitLen = bytes.length * 8;
  const wordCount = Math.ceil(bitLen / 10);
  const totalBits = wordCount * 10;
  const padBits = totalBits - bitLen;

  const words: number[] = [];
  let acc = 0;
  let bitsInAcc = padBits; // Implicit left zero-padding
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bitsInAcc += 8;
    while (bitsInAcc >= 10) {
      bitsInAcc -= 10;
      words.push((acc >>> bitsInAcc) & 0x3ff);
      acc &= (1 << bitsInAcc) - 1;
    }
  }
  return words;
}

function tenBitWordsToBytes(words: readonly number[]): Buffer {
  const totalBits = words.length * 10;
  const padBits = totalBits % 16;
  if (padBits > 8) {
    throw new Slip39Error("INVALID_PADDING", `Invalid SLIP-0039 padding length (${padBits} bits > 8).`);
  }
  const secretBits = totalBits - padBits;
  if (secretBits < SLIP39_MIN_SECRET_BYTES * 8 || secretBits % 16 !== 0) {
    throw new Slip39Error(
      "INVALID_SECRET",
      `Invalid SLIP-0039 secret bit length (${secretBits} bits; must be >= 128 and multiple of 16).`,
    );
  }

  // Verify leading `padBits` of the first word are strictly 0
  const firstWord = words[0] ?? 0;
  if (padBits > 0 && (firstWord >>> (10 - padBits)) !== 0) {
    throw new Slip39Error("INVALID_PADDING", "Non-zero SLIP-0039 padding bits detected.");
  }

  const outBytes = Buffer.alloc(secretBits / 8);
  let acc = firstWord & ((1 << (10 - padBits)) - 1);
  let bitsInAcc = 10 - padBits;
  let byteIdx = 0;
  for (let i = 1; i < words.length; i += 1) {
    acc = (acc << 10) | (words[i] ?? 0);
    bitsInAcc += 10;
    while (bitsInAcc >= 8) {
      bitsInAcc -= 8;
      outBytes[byteIdx++] = (acc >>> bitsInAcc) & 0xff;
      acc &= (1 << bitsInAcc) - 1;
    }
  }
  return outBytes;
}

// ─── Public Types & Two-Level SLIP-0039 API ───────────────────────────────────

export interface Slip39GroupSpec {
  readonly memberThreshold: number;
  readonly memberCount: number;
  readonly label?: string;
}

export interface GenerateSlip39Options {
  readonly masterSecret: Uint8Array;
  readonly groupThreshold: number;
  readonly groups: readonly Slip39GroupSpec[];
  readonly passphrase?: string;
  readonly iterationExponent?: number;
  readonly extendable?: boolean;
  readonly identifier?: number;
}

export interface Slip39EncodedShare {
  readonly identifier: number;
  readonly extendable: boolean;
  readonly iterationExponent: number;
  readonly groupIndex: number;
  readonly groupThreshold: number;
  readonly groupCount: number;
  readonly memberIndex: number;
  readonly memberThreshold: number;
  readonly secretBits: number;
  readonly wordCount: number;
  readonly mnemonic: string;
}

export interface Slip39GroupOutput {
  readonly groupIndex: number;
  readonly label: string;
  readonly memberThreshold: number;
  readonly memberCount: number;
  readonly shares: readonly Slip39EncodedShare[];
}

export interface Slip39GenerationResult {
  readonly identifier: number;
  readonly extendable: boolean;
  readonly iterationExponent: number;
  readonly groupThreshold: number;
  readonly groupCount: number;
  readonly secretBits: number;
  readonly masterSecretFingerprintSha256: string;
  readonly groups: readonly Slip39GroupOutput[];
  readonly zeroCloudEscrow: true;
}

export interface ParsedSlip39Share {
  readonly identifier: number;
  readonly extendable: boolean;
  readonly iterationExponent: number;
  readonly groupIndex: number;
  readonly groupThreshold: number;
  readonly groupCount: number;
  readonly memberIndex: number;
  readonly memberThreshold: number;
  readonly secretBytes: number;
  readonly secretBits: number;
  readonly wordCount: number;
  readonly value: Buffer;
}

export interface Slip39ShareValidationResult {
  readonly valid: boolean;
  readonly errorCode: Slip39ErrorCode | null;
  readonly error: string | null;
  readonly wordCount: number;
  readonly metadata: Omit<ParsedSlip39Share, "value"> | null;
}

export interface Slip39CombineResult {
  readonly masterSecret: Buffer;
  readonly fingerprintSha256: string;
  readonly identifier: number;
  readonly extendable: boolean;
  readonly iterationExponent: number;
  readonly groupThreshold: number;
  readonly groupCount: number;
  readonly usedGroupsCount: number;
  readonly usedSharesCount: number;
}

function encodeShareToMnemonic(params: {
  identifier: number;
  extendable: boolean;
  iterationExponent: number;
  groupIndex: number;
  groupThreshold: number;
  groupCount: number;
  memberIndex: number;
  memberThreshold: number;
  value: Uint8Array;
}): Slip39EncodedShare {
  const id = params.identifier & 0x7fff;
  const extBit = params.extendable ? 1 : 0;
  const e = params.iterationExponent & 0x0f;
  const gi = params.groupIndex & 0x0f;
  const gt = (params.groupThreshold - 1) & 0x0f;
  const g = (params.groupCount - 1) & 0x0f;
  const mi = params.memberIndex & 0x0f;
  const mt = (params.memberThreshold - 1) & 0x0f;

  const w0 = (id >>> 5) & 0x3ff;
  const w1 = ((id & 0x1f) << 5) | (extBit << 4) | e;
  const w2 = (gi << 6) | (gt << 2) | ((g >>> 2) & 0x03);
  const w3 = ((g & 0x03) << 8) | (mi << 4) | mt;

  const valueWords = bytesToTenBitWords(params.value);
  const dataWords = [w0, w1, w2, w3, ...valueWords];
  const checksum = createRs1024Checksum(dataWords, params.extendable);
  const allWords = [...dataWords, ...checksum];
  const mnemonic = allWords.map((idx) => SLIP39_WORDLIST[idx] ?? "").join(" ");

  return {
    identifier: id,
    extendable: params.extendable,
    iterationExponent: e,
    groupIndex: params.groupIndex,
    groupThreshold: params.groupThreshold,
    groupCount: params.groupCount,
    memberIndex: params.memberIndex,
    memberThreshold: params.memberThreshold,
    secretBits: params.value.length * 8,
    wordCount: allWords.length,
    mnemonic,
  };
}

/**
 * Generates spec-compliant two-level SLIP-0039 Shamir recovery shards for `masterSecret`.
 */
export function generateSlip39Shares(options: GenerateSlip39Options): Slip39GenerationResult {
  const secret = Buffer.from(options.masterSecret);
  if (
    secret.length < SLIP39_MIN_SECRET_BYTES ||
    secret.length > SLIP39_MAX_SECRET_BYTES ||
    secret.length % 2 !== 0
  ) {
    secret.fill(0);
    throw new Slip39Error(
      "INVALID_SECRET",
      `Master secret must be 16..64 bytes with even byte length (got ${options.masterSecret.length} bytes).`,
    );
  }

  const groupCount = options.groups.length;
  const groupThreshold = Math.trunc(options.groupThreshold);
  if (
    groupCount < 1 ||
    groupCount > SLIP39_MAX_GROUPS ||
    groupThreshold < 1 ||
    groupThreshold > groupCount
  ) {
    secret.fill(0);
    throw new Slip39Error(
      "INVALID_PARAMETERS",
      `Invalid group threshold/count (${groupThreshold}-of-${groupCount}); must satisfy 1 <= T_G <= G <= 16.`,
    );
  }

  for (let i = 0; i < options.groups.length; i += 1) {
    const g = options.groups[i];
    if (!g) continue;
    if (
      !Number.isInteger(g.memberThreshold) ||
      !Number.isInteger(g.memberCount) ||
      g.memberThreshold < 1 ||
      g.memberThreshold > g.memberCount ||
      g.memberCount > SLIP39_MAX_MEMBERS
    ) {
      secret.fill(0);
      throw new Slip39Error(
        "INVALID_PARAMETERS",
        `Group ${i + 1} has invalid member threshold/count (${g.memberThreshold}-of-${g.memberCount}).`,
      );
    }
    if (g.memberThreshold === 1 && g.memberCount > 1) {
      secret.fill(0);
      throw new Slip39Error(
        "INVALID_PARAMETERS",
        `Group ${i + 1}: SLIP-0039 forbids memberThreshold=1 with memberCount > 1 (use 1-of-1 and copy the share if needed).`,
      );
    }
  }

  const iterationExponent = Math.trunc(options.iterationExponent ?? 1);
  if (iterationExponent < 0 || iterationExponent > 15) {
    secret.fill(0);
    throw new Slip39Error("INVALID_PARAMETERS", `iterationExponent must be 0..15 (got ${iterationExponent}).`);
  }

  const extendable = options.extendable !== false;
  const passphrase = options.passphrase ?? "";
  const identifier =
    options.identifier !== undefined
      ? options.identifier & 0x7fff
      : randomBytes(2).readUInt16BE(0) & 0x7fff;
  const masterSecretFingerprintSha256 = createHash("sha256").update(secret).digest("hex");

  const encryptedMasterSecret = feistelCrypt(
    secret,
    passphrase,
    iterationExponent,
    identifier,
    extendable,
    false,
  );
  secret.fill(0);

  const groupShares = splitSecretLevel(groupThreshold, groupCount, encryptedMasterSecret);
  encryptedMasterSecret.fill(0);

  const groupOutputs: Slip39GroupOutput[] = [];
  try {
    for (let gi = 0; gi < groupCount; gi += 1) {
      const spec = options.groups[gi];
      const groupSecret = groupShares[gi];
      if (!spec || !groupSecret) continue;
      const memberShares = splitSecretLevel(spec.memberThreshold, spec.memberCount, groupSecret);
      const encodedShares: Slip39EncodedShare[] = [];
      for (let mi = 0; mi < spec.memberCount; mi += 1) {
        const shareBuf = memberShares[mi];
        if (!shareBuf) continue;
        encodedShares.push(
          encodeShareToMnemonic({
            identifier,
            extendable,
            iterationExponent,
            groupIndex: gi,
            groupThreshold,
            groupCount,
            memberIndex: mi,
            memberThreshold: spec.memberThreshold,
            value: shareBuf,
          }),
        );
        shareBuf.fill(0);
      }
      groupOutputs.push({
        groupIndex: gi,
        label: spec.label?.trim() || `Group ${gi + 1}`,
        memberThreshold: spec.memberThreshold,
        memberCount: spec.memberCount,
        shares: encodedShares,
      });
    }
  } finally {
    for (const gs of groupShares) gs.fill(0);
  }

  return {
    identifier,
    extendable,
    iterationExponent,
    groupThreshold,
    groupCount,
    secretBits: options.masterSecret.length * 8,
    masterSecretFingerprintSha256,
    groups: groupOutputs,
    zeroCloudEscrow: true,
  };
}

/**
 * Parses and RS1024-verifies a single SLIP-0039 mnemonic share.
 */
export function parseSlip39Mnemonic(mnemonic: string): ParsedSlip39Share {
  const words = mnemonic
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length < SLIP39_MIN_MNEMONIC_WORDS) {
    throw new Slip39Error(
      "INVALID_MNEMONIC",
      `SLIP-0039 mnemonic must contain at least ${SLIP39_MIN_MNEMONIC_WORDS} words (got ${words.length}).`,
    );
  }

  const indices: number[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const idx = SLIP39_WORD_TO_INDEX.get(word);
    if (idx === undefined) {
      throw new Slip39Error(
        "INVALID_MNEMONIC",
        `Unknown SLIP-0039 wordlist word "${word}" at position ${i + 1}.`,
      );
    }
    indices.push(idx);
  }

  const w0 = indices[0] ?? 0;
  const w1 = indices[1] ?? 0;
  const w2 = indices[2] ?? 0;
  const w3 = indices[3] ?? 0;
  const extendable = ((w1 >>> 4) & 0x01) === 1;

  if (!verifyRs1024Checksum(indices, extendable)) {
    throw new Slip39Error(
      "INVALID_CHECKSUM",
      "Invalid SLIP-0039 RS1024 checksum (typo or corrupted mnemonic word).",
    );
  }

  const identifier = ((w0 << 5) | ((w1 >>> 5) & 0x1f)) & 0x7fff;
  const iterationExponent = w1 & 0x0f;
  const groupIndex = (w2 >>> 6) & 0x0f;
  const groupThreshold = ((w2 >>> 2) & 0x0f) + 1;
  const groupCount = (((w2 & 0x03) << 2) | ((w3 >>> 8) & 0x03)) + 1;
  const memberIndex = (w3 >>> 4) & 0x0f;
  const memberThreshold = (w3 & 0x0f) + 1;

  if (groupCount < groupThreshold) {
    throw new Slip39Error(
      "INVALID_PARAMETERS",
      `Invalid share header: groupCount (${groupCount}) < groupThreshold (${groupThreshold}).`,
    );
  }

  const valueWords = indices.slice(SLIP39_METADATA_WORDS, indices.length - SLIP39_CHECKSUM_WORDS);
  const value = tenBitWordsToBytes(valueWords);

  return {
    identifier,
    extendable,
    iterationExponent,
    groupIndex,
    groupThreshold,
    groupCount,
    memberIndex,
    memberThreshold,
    secretBytes: value.length,
    secretBits: value.length * 8,
    wordCount: words.length,
    value,
  };
}

/**
 * Non-throwing validation helper for UI / RPC single-share verification.
 */
export function verifySlip39Mnemonic(mnemonic: string): Slip39ShareValidationResult {
  const wordCount = mnemonic
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0).length;
  try {
    const parsed = parseSlip39Mnemonic(mnemonic);
    const { value, ...metadata } = parsed;
    value.fill(0);
    return {
      valid: true,
      errorCode: null,
      error: null,
      wordCount,
      metadata,
    };
  } catch (err: unknown) {
    const code = err instanceof Slip39Error ? err.code : "INVALID_MNEMONIC";
    return {
      valid: false,
      errorCode: code,
      error: err instanceof Error ? err.message : String(err),
      wordCount,
      metadata: null,
    };
  }
}

/**
 * Combines two-level SLIP-0039 mnemonic shards to recover the original master secret.
 * Strictly enforces RS1024 checksums, common metadata, group threshold T_G, per-group member
 * thresholds T_{M,i}, unique share indices, and constant-time HMAC-SHA256 digest checks.
 */
export function combineSlip39Shares(
  mnemonics: readonly string[],
  passphrase = "",
): Slip39CombineResult {
  if (!Array.isArray(mnemonics) || mnemonics.length === 0) {
    throw new Slip39Error("INSUFFICIENT_GROUPS", "Provide at least one SLIP-0039 share mnemonic.");
  }

  const parsedShares = mnemonics.map((m) => parseSlip39Mnemonic(m));
  try {
    const first = parsedShares[0];
    if (!first) {
      throw new Slip39Error("INSUFFICIENT_GROUPS", "Provide at least one SLIP-0039 share mnemonic.");
    }
    for (let i = 1; i < parsedShares.length; i += 1) {
      const s = parsedShares[i];
      if (!s) continue;
      if (
        s.identifier !== first.identifier ||
        s.extendable !== first.extendable ||
        s.iterationExponent !== first.iterationExponent ||
        s.groupThreshold !== first.groupThreshold ||
        s.groupCount !== first.groupCount ||
        s.secretBytes !== first.secretBytes
      ) {
        throw new Slip39Error(
          "MISMATCHED_SHARES",
          "SLIP-0039 shares do not belong to the same recovery set (identifier, extendable flag, iteration exponent, group parameters, or length mismatch).",
        );
      }
    }

    const byGroup = new Map<number, ParsedSlip39Share[]>();
    for (const share of parsedShares) {
      const list = byGroup.get(share.groupIndex) ?? [];
      list.push(share);
      byGroup.set(share.groupIndex, list);
    }

    if (byGroup.size < first.groupThreshold) {
      throw new Slip39Error(
        "INSUFFICIENT_GROUPS",
        `Insufficient share groups: provided ${byGroup.size} group(s), threshold requires ${first.groupThreshold}.`,
      );
    }

    const recoveredGroupShares: Array<readonly [number, Buffer]> = [];
    let usedSharesCount = 0;
    try {
      for (const [groupIndex, groupMembers] of byGroup.entries()) {
        const firstMember = groupMembers[0];
        if (!firstMember) continue;
        const expectedThreshold = firstMember.memberThreshold;
        const seenMemberIndices = new Set<number>();
        for (const member of groupMembers) {
          if (member.memberThreshold !== expectedThreshold) {
            throw new Slip39Error(
              "MISMATCHED_SHARES",
              `Group ${groupIndex + 1} shares disagree on member threshold (${member.memberThreshold} vs ${expectedThreshold}).`,
            );
          }
          if (seenMemberIndices.has(member.memberIndex)) {
            throw new Slip39Error(
              "DUPLICATE_SHARE_INDEX",
              `Duplicate member index ${member.memberIndex} in group ${groupIndex + 1}.`,
            );
          }
          seenMemberIndices.add(member.memberIndex);
        }

        if (groupMembers.length < expectedThreshold) {
          throw new Slip39Error(
            "INSUFFICIENT_MEMBERS",
            `Group ${groupIndex + 1} requires at least ${expectedThreshold} member share(s), got ${groupMembers.length}.`,
          );
        }

        const groupSecret = recoverSecretLevel(
          expectedThreshold,
          groupMembers.map((m) => [m.memberIndex, m.value] as const),
        );
        recoveredGroupShares.push([groupIndex, groupSecret] as const);
        usedSharesCount += groupMembers.length;
      }

      if (recoveredGroupShares.length !== first.groupThreshold && recoveredGroupShares.length < first.groupThreshold) {
        throw new Slip39Error(
          "INSUFFICIENT_GROUPS",
          `Need ${first.groupThreshold} complete groups, got ${recoveredGroupShares.length}.`,
        );
      }

      const encryptedMasterSecret = recoverSecretLevel(first.groupThreshold, recoveredGroupShares);
      try {
        const masterSecret = feistelCrypt(
          encryptedMasterSecret,
          passphrase,
          first.iterationExponent,
          first.identifier,
          first.extendable,
          true,
        );
        const fingerprintSha256 = createHash("sha256").update(masterSecret).digest("hex");
        return {
          masterSecret,
          fingerprintSha256,
          identifier: first.identifier,
          extendable: first.extendable,
          iterationExponent: first.iterationExponent,
          groupThreshold: first.groupThreshold,
          groupCount: first.groupCount,
          usedGroupsCount: recoveredGroupShares.length,
          usedSharesCount,
        };
      } finally {
        encryptedMasterSecret.fill(0);
      }
    } finally {
      for (const [, buf] of recoveredGroupShares) buf.fill(0);
    }
  } finally {
    for (const s of parsedShares) s.value.fill(0);
  }
}

/**
 * Convenience helper: computes the SHA-256 hex fingerprint of a master secret without exposing it.
 */
export function fingerprintMasterSecret(secret: Uint8Array): string {
  return createHash("sha256").update(secret).digest("hex");
}
