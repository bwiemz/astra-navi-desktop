import {
  constants as cryptoConstants,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";
import {
  AUTH_DATA_FLAG_AT,
  AUTH_DATA_FLAG_UP,
  AUTH_DATA_FLAG_UV,
  COSE_ALG_EDDSA,
  COSE_ALG_ES256,
  decodeBase64UrlStrict,
  publicKeyPemToCoseKeyBuffer,
  sha256Bytes,
  type RealHardwareTransport,
  type SupportedCoseAlg,
  type WebAuthnAssertionPayload,
  type WebAuthnChallengeDescriptor,
  type WebAuthnRegistrationPayload,
} from "../../src/core/webAuthnCborCose.ts";

/**
 * Test-only CTAP2 / WebAuthn L3 cryptographic authenticator harness
 * (`tests/helpers/virtualCtap2TestHelper.ts`).
 *
 * Strictly confined to `tests/helpers/` — NEVER imported or exported by production `src/`.
 * Used purely by unit/integration tests to feed genuine `node:crypto` ES256 / Ed25519 / RS256
 * WebAuthn L3 ceremonies (and adversarial UV=0 / replay / rollback / virtual-transport rejection
 * probes) into `HardwarePresenceAuthManager`.
 */

export interface VirtualCtap2Options {
  readonly alg?: SupportedCoseAlg;
  readonly label?: string;
  readonly transport?: RealHardwareTransport;
  readonly aaguidHex?: string;
  readonly initialSignCount?: number;
  readonly prfSupported?: boolean;
  readonly prfSecretSeed?: Buffer;
}

export class VirtualCtap2Authenticator {
  readonly alg: SupportedCoseAlg;
  readonly label: string;
  readonly transport: RealHardwareTransport;
  readonly aaguidHex: string;
  readonly credentialIdB64u: string;
  readonly prfSupported: boolean;
  readonly publicKeyPem: string;
  private readonly privateKeyPem: string;
  private readonly prfMasterSecret: Buffer;
  private signCount: number;

  constructor(options: VirtualCtap2Options = {}) {
    this.alg = options.alg ?? COSE_ALG_ES256;
    this.label = options.label?.trim() || "Test Harness Hardware Authenticator";
    this.transport = options.transport ?? "usb_fido2";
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
    overrideTransport?: RealHardwareTransport | "virtual_ctap2";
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
      transport: (input.overrideTransport ?? this.transport) as RealHardwareTransport,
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
