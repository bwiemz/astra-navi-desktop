import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import type { QuestionFacts } from "../shared/questionFacts.ts";
import { shown } from "./fleetRules.ts";
import type { AnsweredFrom, StepQuestion } from "./missionPlan.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import { cardFacts } from "./questionFacts.ts";

/**
 * Putting a mission's step to the user, wherever they are.
 *
 * A step that needs a yes is asked about at the PC, and (unless it touches a place
 * where secrets are kept) offered as a card to the user's signed-in devices. Whoever
 * answers first settles it; the question is then taken down everywhere else. Nothing
 * answers by itself: with nobody there, a question waits.
 *
 * While a game has the graphics card nothing is put on the PC's screen: a question
 * popping up over a game takes the keys away from it. The card on the phone is still
 * there, and the PC is asked when the game ends.
 */

/** A question as a device is shown it: everything needed to decide, and nothing else. */
export interface ApprovalCard {
  id: string;
  mission: string;
  missionId: string;
  /** "Step 2 of 5". */
  step: number;
  steps: number;
  title: string;
  /** "this PC", or a machine's name. */
  where: string;
  /**
   * The exact command that will run. A character in it that would not show, or would
   * redraw what is beside it, is written out as its number (<U+202E>), so that what is
   * read is what runs.
   */
  command: string;
  /** Why it is being asked about. */
  reason: string;
  askedAt: string;
  /** True when the card is sensitive / PC-only (populated on `allCards()` for strict 403 enforcement). */
  sensitive?: boolean;
  /** The checker's plain facts: what it touches, whether it can be undone, what is sent. */
  facts?: QuestionFacts;
}

export interface ApprovalDeps {
  /**
   * Shows the question at the PC and resolves with the answer, or null when it was
   * closed without one (the signal was aborted). Must not answer by itself.
   */
  showAtPc(card: ApprovalCard, sensitive: boolean, signal: AbortSignal): Promise<boolean | null>;
  /** Offers the card to signed-in devices, and takes it down again. */
  offer?(card: ApprovalCard): void;
  withdraw?(id: string): void;
  gameOn?(): boolean;
  /** How often to look whether a game has ended, in milliseconds. */
  lookAgainMs?: number;
  /** Told of every answer, for the record of what was done and where it was said. */
  onAnswered?(card: ApprovalCard, allowed: boolean, by: AnsweredFrom): void;
  now?(): Date;
}

/**
 * What answering an open question came to: it was settled; there is no such open question
 * (answered already, taken down, or never asked); or it is not this surface's to answer (a
 * device, and a question only the PC may answer), so it is still open.
 */
export type ApprovalAnswerOutcome = "settled" | "absent" | "refused";

interface Waiting {
  card: ApprovalCard;
  sensitive: boolean;
  settle(answer: { allowed: boolean; by: AnsweredFrom }): void;
}

export class ApprovalDesk {
  private readonly deps: ApprovalDeps;
  private readonly waiting = new Map<string, Waiting>();

  constructor(deps: ApprovalDeps) {
    this.deps = deps;
  }

  /** The questions open now that a device may answer, oldest first. */
  cards(): ApprovalCard[] {
    return [...this.waiting.values()]
      .filter((entry) => !entry.sensitive)
      .map((entry) => ({ ...entry.card }));
  }

  /** All open approval cards (including sensitive ones), strictly for local PC inspection. */
  allCards(): ApprovalCard[] {
    return [...this.waiting.values()].map((entry) => ({
      ...entry.card,
      sensitive: entry.sensitive,
    }));
  }

  /**
   * Answers an open question from the PC or a device, and says which case it was. A device
   * is refused a question only the PC may answer; that question stays open.
   */
  answer(id: string, allowed: boolean, by: AnsweredFrom): ApprovalAnswerOutcome {
    const entry = this.waiting.get(id);
    if (!entry) return "absent";
    if (by.from === "pc") {
      entry.settle({ allowed, by: { from: "pc" } });
      return "settled";
    }
    if (entry.sensitive) return "refused";
    entry.settle({ allowed, by: { from: "device", name: by.name.slice(0, 60) || "a device" } });
    return "settled";
  }

  /** Settles an open approval card directly from the local PC (e.g. Mission Control). */
  answerFromPc(id: string, allowed: boolean): boolean {
    return this.answer(id, allowed, { from: "pc" }) === "settled";
  }

  /**
   * An answer given on a device. True when it settled the question; false when there
   * is no such question (it was answered already, or never was one a device may answer).
   *
   * `device` is the name the device gave itself. It goes into the record as a device's
   * name and nothing more: whatever it says, the answer is recorded as given on a device.
   * Whether the device may answer at all is the station's to check before calling this.
   */
  answerFromDevice(id: string, allowed: boolean, device: string): boolean {
    return this.answer(id, allowed, { from: "device", name: device }) === "settled";
  }

  /** Puts one step to the user. Resolves when somebody answers; rejects when `signal` is aborted first. */
  ask(
    question: StepQuestion,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; by: AnsweredFrom }> {
    const { mission, step, index } = question;
    const card: ApprovalCard = {
      id: randomBytes(16).toString("base64url"),
      mission: mission.title,
      missionId: mission.id,
      step: index + 1,
      steps: mission.steps.length,
      title: step.title,
      where: step.where === "here" ? "this PC" : step.whereName,
      command: shown(step.command),
      reason: question.reason,
      askedAt: (this.deps.now?.() ?? new Date()).toISOString(),
      facts:
        question.facts ??
        cardFacts({
          title: step.title,
          command: step.command,
          sensitive: question.sensitive,
          reason: question.reason,
          ...(step.where === "here" ? {} : { elsewhere: step.whereName }),
        }),
    };
    return new Promise((resolve, reject) => {
      const atPc = new AbortController();
      let done = false;
      let holding: NodeJS.Timeout | null = null;
      const finish = (): void => {
        done = true;
        if (holding) clearTimeout(holding);
        this.waiting.delete(card.id);
        atPc.abort();
        if (!question.sensitive) this.deps.withdraw?.(card.id);
        signal.removeEventListener("abort", stopped);
      };
      const settle = (answer: { allowed: boolean; by: AnsweredFrom }): void => {
        if (done) return;
        finish();
        try {
          this.deps.onAnswered?.(card, answer.allowed, answer.by);
        } catch {
          // keeping the record must not lose the answer
        }
        resolve(answer);
      };
      const stopped = (): void => {
        if (done) return;
        finish();
        reject(new Error("The question was taken down before anyone answered."));
      };
      if (signal.aborted) {
        reject(new Error("The question was taken down before anyone answered."));
        return;
      }
      signal.addEventListener("abort", stopped);
      this.waiting.set(card.id, { card, sensitive: question.sensitive, settle });
      if (!question.sensitive) this.deps.offer?.(card);

      const showAtPc = (): void => {
        if (done) return;
        // Not over a game: looked at again in a while.
        if (this.deps.gameOn?.()) {
          holding = setTimeout(showAtPc, this.deps.lookAgainMs ?? 30_000);
          holding.unref();
          return;
        }
        const again = (): void => {
          if (done) return;
          holding = setTimeout(showAtPc, this.deps.lookAgainMs ?? 30_000);
          holding.unref();
        };
        let showing: Promise<boolean | null>;
        try {
          showing = this.deps.showAtPc(card, question.sensitive, atPc.signal);
        } catch (error) {
          showing = Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
        showing.then(
          (answer) => {
            if (answer !== null) settle({ allowed: answer, by: { from: "pc" } });
          },
          (error: unknown) => {
            // The window could not be put up: that is no answer, and the question must
            // not be left with nowhere to be answered. It is put up again in a while.
            if (done) return;
            console.warn("[missions] a step's question could not be shown at the PC:", error);
            again();
          },
        );
      };
      showAtPc();
    });
  }
}

export type CrossDeviceAttestationType = "biometric" | "watch_tap" | "pin" | "xr_tap";
export type CrossDeviceApprovalAlgorithm = "hmac-sha256" | "ed25519";

export type CrossDeviceApprovalVerifyErrorCode =
  | "PC_ONLY_ACTION_REJECTED"
  | "INVALID_TOKEN_SHAPE"
  | "TOKEN_EXPIRED"
  | "TOKEN_REPLAYED"
  | "TOKEN_SIGNATURE_INVALID"
  | "TOKEN_BINDING_MISMATCH";

export interface CrossDeviceApprovalToken {
  tokenId: string;
  approvalId: string;
  /** Optional explicit queued action ID bound alongside `approvalId`. */
  actionId?: string;
  actionDigest: string;
  deviceId: string;
  attestationType: CrossDeviceAttestationType;
  /** Defaults to `"hmac-sha256"` when omitted for backwards compatibility. */
  algorithm?: CrossDeviceApprovalAlgorithm;
  expiresAt: number;
  signature: string;
}

export interface MintCrossDeviceApprovalTokenInput {
  approvalId: string;
  actionId?: string;
  actionDigest: string;
  deviceId: string;
  attestationType: CrossDeviceAttestationType;
  algorithm?: CrossDeviceApprovalAlgorithm;
  expiresAt?: number;
  ttlMs?: number;
  tokenId?: string;
  secret?: string | Buffer;
  /** Ed25519 PKCS#8 private key PEM when `algorithm === "ed25519"`. */
  privateKeyPem?: string | Buffer;
  now?: number;
}

export interface VerifyCrossDeviceApprovalTokenContext {
  expectedApprovalId?: string;
  expectedActionId?: string;
  expectedActionDigest?: string;
  expectedDeviceId?: string;
  allowedAttestationTypes?: readonly CrossDeviceAttestationType[];
  /** When true, fails closed with `PC_ONLY_ACTION_REJECTED` even for a valid Phone/Watch token. */
  pcOnly?: boolean;
  secret?: string | Buffer;
  /** Ed25519 SPKI public key PEM required when verifying an `"ed25519"` token. */
  publicKeyPem?: string | Buffer;
  now?: number;
  maxTtlMs?: number;
  seenTokenIds?: Map<string, number>;
  consume?: boolean;
}

export type VerifyCrossDeviceApprovalTokenResult =
  | { readonly ok: true; readonly token: CrossDeviceApprovalToken }
  | {
      readonly ok: false;
      readonly code: CrossDeviceApprovalVerifyErrorCode;
      readonly reason: string;
    };

const DEFAULT_APPROVAL_TOKEN_TTL_MS = 5 * 60_000;
const MAX_APPROVAL_TOKEN_TTL_MS = 15 * 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ATTESTATION_TYPES: ReadonlySet<string> = new Set(["biometric", "watch_tap", "pin", "xr_tap"]);

let processApprovalSecret: Buffer | null = null;

function resolveApprovalSecret(secret?: string | Buffer): Buffer {
  if (Buffer.isBuffer(secret) && secret.length > 0) return secret;
  if (typeof secret === "string" && secret.length > 0) return Buffer.from(secret, "utf8");
  if (!processApprovalSecret) {
    processApprovalSecret = randomBytes(32);
  }
  return processApprovalSecret;
}

/** Computes the canonical 64-hex SHA-256 digest of an approval card command. */
export function hashApprovalCommand(command: string): string {
  return createHash("sha256").update(command, "utf8").digest("hex");
}

function approvalTokenSigningBytes(token: Omit<CrossDeviceApprovalToken, "signature">): Buffer {
  return canonicalJsonBytes({
    tokenId: token.tokenId,
    approvalId: token.approvalId,
    ...(token.actionId ? { actionId: token.actionId } : {}),
    actionDigest: token.actionDigest.toLowerCase(),
    deviceId: token.deviceId,
    attestationType: token.attestationType,
    ...(token.algorithm && token.algorithm !== "hmac-sha256"
      ? { algorithm: token.algorithm }
      : {}),
    expiresAt: token.expiresAt,
  });
}

/** Mints an HMAC-SHA256 or Ed25519 signed, bounded-TTL approval token bound to device, action digest, and attestation. */
export function mintCrossDeviceApprovalToken(
  input: MintCrossDeviceApprovalTokenInput,
): CrossDeviceApprovalToken {
  const approvalId = input.approvalId.trim();
  const actionId = typeof input.actionId === "string" ? input.actionId.trim() : "";
  const actionDigest = input.actionDigest.trim().toLowerCase();
  const deviceId = input.deviceId.trim();
  const algorithm: CrossDeviceApprovalAlgorithm = input.algorithm ?? "hmac-sha256";
  if (!approvalId || approvalId.length > 128) {
    throw new Error("CrossDeviceApprovalToken requires a valid approvalId.");
  }
  if (actionId.length > 128) {
    throw new Error("CrossDeviceApprovalToken actionId exceeds 128 characters.");
  }
  if (!SHA256_HEX_RE.test(actionDigest)) {
    throw new Error("CrossDeviceApprovalToken requires a 64-hex SHA-256 actionDigest.");
  }
  if (!deviceId || deviceId.length > 128) {
    throw new Error("CrossDeviceApprovalToken requires a valid deviceId.");
  }
  if (!ATTESTATION_TYPES.has(input.attestationType)) {
    throw new Error(`Unsupported attestationType "${String(input.attestationType)}".`);
  }
  if (algorithm !== "hmac-sha256" && algorithm !== "ed25519") {
    throw new Error(`Unsupported algorithm "${String(algorithm)}".`);
  }
  const now = input.now ?? Date.now();
  const rawExpires =
    input.expiresAt !== undefined
      ? Math.trunc(input.expiresAt)
      : Math.trunc(now + Math.max(1000, Math.min(MAX_APPROVAL_TOKEN_TTL_MS, input.ttlMs ?? DEFAULT_APPROVAL_TOKEN_TTL_MS)));
  if (!Number.isFinite(rawExpires) || rawExpires <= now) {
    throw new Error("CrossDeviceApprovalToken expiresAt must be in the future.");
  }
  const tokenId = (input.tokenId?.trim() || randomBytes(16).toString("base64url")).slice(0, 128);
  const unsigned: Omit<CrossDeviceApprovalToken, "signature"> = {
    tokenId,
    approvalId,
    ...(actionId ? { actionId } : {}),
    actionDigest,
    deviceId,
    attestationType: input.attestationType,
    ...(algorithm !== "hmac-sha256" ? { algorithm } : {}),
    expiresAt: rawExpires,
  };
  let signature: string;
  if (algorithm === "ed25519") {
    if (!input.privateKeyPem) {
      throw new Error("CrossDeviceApprovalToken ed25519 signing requires privateKeyPem.");
    }
    const key = createPrivateKey(input.privateKeyPem);
    signature = cryptoSign(null, approvalTokenSigningBytes(unsigned), key).toString("base64url");
  } else {
    signature = createHmac("sha256", resolveApprovalSecret(input.secret))
      .update(approvalTokenSigningBytes(unsigned))
      .digest("base64url");
  }
  return { ...unsigned, signature };
}

/**
 * Cryptographically verifies a `CrossDeviceApprovalToken` with structured error codes.
 * Enforces `pcOnly` fail-closed (`PC_ONLY_ACTION_REJECTED`), expiry, HMAC-SHA256/Ed25519
 * signature verification, action/device binding, and single-use `tokenId` anti-replay.
 */
export function verifyCrossDeviceApprovalTokenDetailed(
  token: unknown,
  ctx: VerifyCrossDeviceApprovalTokenContext = {},
): VerifyCrossDeviceApprovalTokenResult {
  if (ctx.pcOnly === true) {
    return {
      ok: false,
      code: "PC_ONLY_ACTION_REJECTED",
      reason: "PC-only high-impact action cannot be approved via a remote Phone/Watch token.",
    };
  }
  if (typeof token !== "object" || token === null || Array.isArray(token)) {
    return {
      ok: false,
      code: "INVALID_TOKEN_SHAPE",
      reason: "CrossDeviceApprovalToken must be a JSON object.",
    };
  }
  const record = token as Record<string, unknown>;
  const tokenId = typeof record["tokenId"] === "string" ? record["tokenId"].trim() : "";
  const approvalId = typeof record["approvalId"] === "string" ? record["approvalId"].trim() : "";
  const rawActionId = record["actionId"];
  const actionId = typeof rawActionId === "string" ? rawActionId.trim() : "";
  const actionDigest =
    typeof record["actionDigest"] === "string" ? record["actionDigest"].trim().toLowerCase() : "";
  const deviceId = typeof record["deviceId"] === "string" ? record["deviceId"].trim() : "";
  const attestationType = record["attestationType"];
  const rawAlg = record["algorithm"];
  const algorithm: CrossDeviceApprovalAlgorithm =
    rawAlg === undefined ? "hmac-sha256" : rawAlg === "ed25519" ? "ed25519" : rawAlg === "hmac-sha256" ? "hmac-sha256" : ("invalid" as CrossDeviceApprovalAlgorithm);
  const expiresAt = record["expiresAt"];
  const signature = typeof record["signature"] === "string" ? record["signature"].trim() : "";

  if (!tokenId || tokenId.length > 128) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Invalid or missing tokenId." };
  }
  if (!approvalId || approvalId.length > 128) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Invalid or missing approvalId." };
  }
  if (rawActionId !== undefined && (typeof rawActionId !== "string" || actionId.length === 0 || actionId.length > 128)) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Invalid actionId." };
  }
  if (!SHA256_HEX_RE.test(actionDigest)) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Invalid 64-hex actionDigest." };
  }
  if (!deviceId || deviceId.length > 128) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Invalid or missing deviceId." };
  }
  if (typeof attestationType !== "string" || !ATTESTATION_TYPES.has(attestationType)) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Unsupported attestationType." };
  }
  if (algorithm !== "hmac-sha256" && algorithm !== "ed25519") {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Unsupported signature algorithm." };
  }
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Invalid expiresAt timestamp." };
  }
  if (!signature || !/^[A-Za-z0-9_-]{32,128}$/.test(signature)) {
    return { ok: false, code: "INVALID_TOKEN_SHAPE", reason: "Malformed signature encoding." };
  }

  const now = ctx.now ?? Date.now();
  const maxTtlMs = ctx.maxTtlMs ?? MAX_APPROVAL_TOKEN_TTL_MS;
  if (expiresAt <= now || expiresAt > now + maxTtlMs) {
    return { ok: false, code: "TOKEN_EXPIRED", reason: "CrossDeviceApprovalToken is expired or exceeds max TTL." };
  }

  if (ctx.expectedApprovalId !== undefined && approvalId !== ctx.expectedApprovalId) {
    return { ok: false, code: "TOKEN_BINDING_MISMATCH", reason: "Token approvalId does not match target approval." };
  }
  if (
    ctx.expectedActionId !== undefined &&
    (actionId ? actionId !== ctx.expectedActionId : approvalId !== ctx.expectedActionId)
  ) {
    return { ok: false, code: "TOKEN_BINDING_MISMATCH", reason: "Token actionId does not match target action." };
  }
  if (ctx.expectedDeviceId !== undefined && deviceId !== ctx.expectedDeviceId) {
    return { ok: false, code: "TOKEN_BINDING_MISMATCH", reason: "Token deviceId does not match authenticated device." };
  }
  if (
    ctx.allowedAttestationTypes !== undefined &&
    !ctx.allowedAttestationTypes.includes(attestationType as CrossDeviceAttestationType)
  ) {
    return { ok: false, code: "TOKEN_BINDING_MISMATCH", reason: "Token attestationType is not permitted." };
  }
  if (ctx.expectedActionDigest !== undefined) {
    const expectedNorm = ctx.expectedActionDigest.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(expectedNorm)) {
      return { ok: false, code: "TOKEN_BINDING_MISMATCH", reason: "Invalid expectedActionDigest." };
    }
    const actualDigestBuf = Buffer.from(actionDigest, "utf8");
    const expectedDigestBuf = Buffer.from(expectedNorm, "utf8");
    if (
      actualDigestBuf.length !== expectedDigestBuf.length ||
      !timingSafeEqual(actualDigestBuf, expectedDigestBuf)
    ) {
      return { ok: false, code: "TOKEN_BINDING_MISMATCH", reason: "Token actionDigest does not match canonical action." };
    }
  }

  let providedSigBuf: Buffer;
  try {
    providedSigBuf = Buffer.from(signature, "base64url");
  } catch {
    return { ok: false, code: "TOKEN_SIGNATURE_INVALID", reason: "Unable to decode signature." };
  }

  const unsigned: Omit<CrossDeviceApprovalToken, "signature"> = {
    tokenId,
    approvalId,
    ...(actionId ? { actionId } : {}),
    actionDigest,
    deviceId,
    attestationType: attestationType as CrossDeviceAttestationType,
    ...(algorithm !== "hmac-sha256" ? { algorithm } : {}),
    expiresAt,
  };
  const signingBytes = approvalTokenSigningBytes(unsigned);

  if (algorithm === "ed25519") {
    if (!ctx.publicKeyPem) {
      return {
        ok: false,
        code: "TOKEN_SIGNATURE_INVALID",
        reason: "Ed25519 public key is required to verify ed25519 approval token.",
      };
    }
    try {
      const pubKey = createPublicKey(ctx.publicKeyPem);
      const valid = cryptoVerify(null, signingBytes, pubKey, providedSigBuf);
      if (!valid) {
        return { ok: false, code: "TOKEN_SIGNATURE_INVALID", reason: "Ed25519 signature verification failed." };
      }
    } catch {
      return { ok: false, code: "TOKEN_SIGNATURE_INVALID", reason: "Invalid Ed25519 key or signature." };
    }
  } else {
    const expectedSigBuf = createHmac("sha256", resolveApprovalSecret(ctx.secret))
      .update(signingBytes)
      .digest();
    if (
      providedSigBuf.length !== expectedSigBuf.length ||
      !timingSafeEqual(providedSigBuf, expectedSigBuf)
    ) {
      return { ok: false, code: "TOKEN_SIGNATURE_INVALID", reason: "HMAC-SHA256 signature verification failed." };
    }
  }

  if (ctx.seenTokenIds) {
    for (const [seenId, exp] of ctx.seenTokenIds) {
      if (exp <= now) ctx.seenTokenIds.delete(seenId);
    }
    if (ctx.seenTokenIds.has(tokenId)) {
      return { ok: false, code: "TOKEN_REPLAYED", reason: "CrossDeviceApprovalToken nonce/tokenId was already consumed." };
    }
    if (ctx.consume !== false) {
      ctx.seenTokenIds.set(tokenId, expiresAt);
    }
  }

  return {
    ok: true,
    token: { ...unsigned, signature },
  };
}

/** Cryptographically verifies a CrossDeviceApprovalToken against expiry, signature, bindings, and replay map. */
export function verifyCrossDeviceApprovalToken(
  token: unknown,
  ctx: VerifyCrossDeviceApprovalTokenContext = {},
): boolean {
  return verifyCrossDeviceApprovalTokenDetailed(token, ctx).ok;
}
