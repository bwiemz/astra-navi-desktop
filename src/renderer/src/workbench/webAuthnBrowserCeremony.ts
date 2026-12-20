import type {
  HardwareAuthSdJwtActionResult,
  HardwareAuthSdJwtWorkbenchBridge,
} from "../../../shared/v80HardwareAuthSdJwtIpc.ts";
import type { WebAuthnPrfPurpose } from "../../../core/hardwarePresenceAuth.ts";

/**
 * Pure browser/Electron WebAuthn Level 3 (`navigator.credentials.create/get` + `prf`)
 * ceremony helper (`src/renderer/src/workbench/webAuthnBrowserCeremony.ts`).
 */

interface WebAuthnPrfExtensionResult {
  readonly prf?: {
    readonly enabled?: boolean;
    readonly results?: { readonly first?: ArrayBuffer };
  };
}

function bytesToBase64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replaceAll("+", "-").replaceAll("/", "_");
  let end = b64.length;
  while (end > 0 && b64.charCodeAt(end - 1) === 61) end -= 1;
  return b64.slice(0, end);
}

function base64UrlToUint8Array(b64u: string): Uint8Array<ArrayBuffer> {
  const padded =
    b64u.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (b64u.length % 4)) % 4);
  const bin = atob(padded);
  const arr = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
  return arr;
}

export async function probeBrowserPlatformAuthenticator(): Promise<boolean> {
  try {
    if (
      typeof PublicKeyCredential === "undefined" ||
      typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== "function"
    ) {
      return false;
    }
    return Boolean(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
  } catch {
    return false;
  }
}

function currentHttpOrigin(): string | undefined {
  return typeof window !== "undefined" && window.location?.origin?.startsWith("http")
    ? window.location.origin
    : undefined;
}

export async function performBrowserPlatformRegistration(input: {
  readonly credentials: HardwareAuthSdJwtWorkbenchBridge;
  readonly label: string;
  readonly platform: string;
}): Promise<HardwareAuthSdJwtActionResult | null> {
  const origin = currentHttpOrigin();
  // Packaged Electron windows load via `file://`, where Chromium rejects WebAuthn with SecurityError.
  // Route through the ephemeral `http://localhost:<port>` Secure Context ceremony host in main.
  if (!origin && typeof input.credentials.runPackagedRegistration === "function") {
    return input.credentials.runPackagedRegistration({
      label: input.label,
      platform: input.platform,
    });
  }
  if (typeof navigator === "undefined" || !navigator.credentials?.create) return null;
  const begin = await input.credentials.beginRegistration(origin ? { expectedOrigin: origin } : {});
  if (!begin.ok || !begin.challenge) return begin;

  const prfSalt = new Uint8Array(new ArrayBuffer(32));
  crypto.getRandomValues(prfSalt);
  const userId = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(userId);

  const created = (await navigator.credentials.create({
    publicKey: {
      challenge: base64UrlToUint8Array(begin.challenge.challengeB64u),
      rp: { id: begin.challenge.rpId, name: "Astra Navi" },
      user: { id: userId, name: "astra-owner", displayName: "Astra Navi Owner" },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -8 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        userVerification: "required",
      },
      extensions: {
        prf: { eval: { first: prfSalt } },
      } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!created || !(created.response instanceof AuthenticatorAttestationResponse)) return null;

  const resp = created.response;
  const authDataBuf =
    typeof resp.getAuthenticatorData === "function" ? resp.getAuthenticatorData() : null;
  const ext = created.getClientExtensionResults() as WebAuthnPrfExtensionResult;
  return input.credentials.enrollAuthenticator({
    externalSubmission: {
      challengeId: begin.challenge.challengeId,
      label: input.label,
      transport: input.platform === "darwin" ? "platform_enclave" : "platform_tpm",
      clientDataJSONB64u: bytesToBase64Url(resp.clientDataJSON),
      authenticatorDataB64u: authDataBuf ? bytesToBase64Url(authDataBuf) : "",
      attestationObjectB64u: bytesToBase64Url(resp.attestationObject),
      prfSupported: ext.prf?.enabled === true,
    },
  });
}

export async function performBrowserPlatformAssertion(input: {
  readonly credentials: HardwareAuthSdJwtWorkbenchBridge;
  readonly purpose: WebAuthnPrfPurpose;
  readonly contextId: string;
  readonly fallbackCredentialIdB64u: string;
}): Promise<HardwareAuthSdJwtActionResult | null> {
  const origin = currentHttpOrigin();
  if (!origin && typeof input.credentials.runPackagedAssertion === "function") {
    return input.credentials.runPackagedAssertion({
      purpose: input.purpose,
      contextId: input.contextId,
      fallbackCredentialIdB64u: input.fallbackCredentialIdB64u,
    });
  }
  if (typeof navigator === "undefined" || !navigator.credentials?.get) return null;
  const begin = await input.credentials.beginAssertion({
    purpose: input.purpose,
    contextId: input.contextId,
    ...(origin ? { expectedOrigin: origin } : {}),
  });
  if (!begin.ok || !begin.challenge) return begin;

  const allowCredentials: PublicKeyCredentialDescriptor[] = (
    begin.allowCredentialIds ?? [input.fallbackCredentialIdB64u]
  ).map((id) => ({ type: "public-key", id: base64UrlToUint8Array(id) }));

  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToUint8Array(begin.challenge.challengeB64u),
      rpId: begin.challenge.rpId,
      allowCredentials,
      userVerification: "required",
      ...(begin.challenge.prfSaltB64u
        ? {
            extensions: {
              prf: { eval: { first: base64UrlToUint8Array(begin.challenge.prfSaltB64u) } },
            } as AuthenticationExtensionsClientInputs,
          }
        : {}),
    },
  })) as PublicKeyCredential | null;
  if (!assertion || !(assertion.response instanceof AuthenticatorAssertionResponse)) return null;

  const ext = assertion.getClientExtensionResults() as WebAuthnPrfExtensionResult;
  const prfFirst = ext.prf?.results?.first;
  return input.credentials.verifyPresence({
    requirePrf: Boolean(prfFirst),
    externalSubmission: {
      challengeId: begin.challenge.challengeId,
      credentialIdB64u: bytesToBase64Url(assertion.rawId),
      clientDataJSONB64u: bytesToBase64Url(assertion.response.clientDataJSON),
      authenticatorDataB64u: bytesToBase64Url(assertion.response.authenticatorData),
      signatureB64u: bytesToBase64Url(assertion.response.signature),
      ...(prfFirst ? { prfOutputFirstB64u: bytesToBase64Url(prfFirst) } : {}),
    },
  });
}
