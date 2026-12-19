import { randomBytes } from "node:crypto";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { ExternalConcierge } from "../../core/externalConcierge.ts";
import {
  AUTH_DATA_FLAG_UP,
  COSE_ALG_EDDSA,
  COSE_ALG_ES256,
  HardwarePresenceAuthManager,
  probeHardwarePresenceCapabilities,
  VirtualCtap2Authenticator,
  type HardwarePresenceProbeReport,
  type HardwareProbeEnv,
  type SupportedCoseAlg,
  type WebAuthnPrfPurpose,
} from "../../core/hardwarePresenceAuth.ts";
import {
  auditSdJwtWireLeakage,
  buildRfc9901Presentation,
  generateRfc9901KeyPair,
  issueRfc9901SdJwt,
  SdJwtCredentialVault,
  verifyRfc9901SdJwt,
  type Rfc9901SigningAlg,
  type Rfc9901VerificationResult,
} from "../../core/sdJwtConcierge.ts";
import { withoutSecrets } from "../../core/secrets.ts";
import type {
  HardwareAuthEnrollRequest,
  HardwareAuthSdJwtActionResult,
  HardwareAuthSdJwtSnapshotView,
  HardwareAuthVerifyPresenceRequest,
  LastPresentedSdJwtView,
  SdJwtIssueCredentialRequest,
  SdJwtPresentCredentialRequest,
  SdJwtPreviewDisclosureRequest,
  SdJwtVerifyPresentationRequest,
} from "../../shared/v80HardwareAuthSdJwtIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Roadmap v8 Phase `v8.0` Track 2 Daemon RPC Controller
 * (`src/daemon/handlers/hardwareAuthConciergeHandlers.ts`).
 *
 * Strictly zero `"electron"` imports (pure Node daemon layer).
 * Hosts:
 * - `HardwarePresenceAuthManager` (`hardware-presence-auth.enc` — W3C WebAuthn L3 `prf` +
 *   non-bypassable hardware lock + real OS TPM/FIDO2/WinHello/Secure Enclave probe)
 * - `SdJwtCredentialVault` (`concierge-sdjwt-vault.enc` — live IETF RFC 9901 SD-JWT + `kb+jwt`)
 * - `ExternalConcierge` (wired live to `SdJwtCredentialVault` + `HardwarePresenceAuthManager`)
 *
 * Cold-boot invariant (`CLM-60`): strictly lazy — ZERO disk writes and ZERO subprocess probes
 * until an explicit RPC or Workbench UI call triggers it.
 *
 * Vault-Lock Invariant:
 * - When `isLocked()` is true, `getSnapshot()` returns strictly redacted state (`vaultLocked: true`,
 *   `0` authenticators, `0` credentials, `0` audit entries, `null` last presentation/verification).
 * - Every mutating RPC refuses fail-closed with `VAULT_LOCKED`.
 */

export interface HardwareAuthConciergeHandlerDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly hardwareProbeEnv?: HardwareProbeEnv;
  readonly now?: () => Date;
}

export interface HardwareAuthConciergeController {
  getHardwareAuthManager(): HardwarePresenceAuthManager;
  getSdJwtVault(): SdJwtCredentialVault;
  getExternalConcierge(): ExternalConcierge;
  getSnapshot(): Promise<HardwareAuthSdJwtSnapshotView>;
  probeHardware(): Promise<HardwareAuthSdJwtActionResult>;
  enrollAuthenticator(request?: HardwareAuthEnrollRequest): Promise<HardwareAuthSdJwtActionResult>;
  revokeAuthenticator(credentialIdB64u: string): Promise<HardwareAuthSdJwtActionResult>;
  setHardwareLock(required: boolean): Promise<HardwareAuthSdJwtActionResult>;
  verifyPresence(request?: HardwareAuthVerifyPresenceRequest): Promise<HardwareAuthSdJwtActionResult>;
  issueCredential(request?: SdJwtIssueCredentialRequest): Promise<HardwareAuthSdJwtActionResult>;
  previewDisclosure(request: SdJwtPreviewDisclosureRequest): Promise<HardwareAuthSdJwtActionResult>;
  presentCredential(request: SdJwtPresentCredentialRequest): Promise<HardwareAuthSdJwtActionResult>;
  verifyPresentation(request: SdJwtVerifyPresentationRequest): Promise<HardwareAuthSdJwtActionResult>;
  deleteCredential(credentialId: string): Promise<HardwareAuthSdJwtActionResult>;
  runSelfTest(): Promise<HardwareAuthSdJwtActionResult>;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

const SAMPLE_6CLAIM_CREDENTIAL: Readonly<Record<string, unknown>> = Object.freeze({
  name: "Jordan Avery",
  email: "jordan.avery@example.invalid",
  dob: "1991-04-17",
  ssn_last4: "4829",
  address: "742 Evergreen Terrace, Seattle, WA 98101",
  membership_tier: "platinum_verified",
});

function defaultUnprobedReport(now: () => Date): HardwarePresenceProbeReport {
  return {
    platform: process.platform,
    probedAt: now().toISOString(),
    primaryMode: "passphrase_fallback",
    passphraseFallbackAvailable: true,
    hardwareReady: false,
    capabilities: [],
    summary: "not_yet_probed (click Probe Hardware or open Credentials tab)",
  };
}

export function createHardwareAuthConciergeHandlers(
  deps: HardwareAuthConciergeHandlerDeps,
): HardwareAuthConciergeController {
  const now = deps.now ?? (() => new Date());

  let hwManager: HardwarePresenceAuthManager | null = null;
  let sdJwtVault: SdJwtCredentialVault | null = null;
  let externalConcierge: ExternalConcierge | null = null;
  let lastProbe: HardwarePresenceProbeReport | null = null;
  let lastPresentation: LastPresentedSdJwtView | null = null;
  let lastVerification: Rfc9901VerificationResult | null = null;
  // In-memory virtual CTAP2 authenticators created in this daemon session for live local proofs.
  const sessionVirtualAuthenticators = new Map<string, VirtualCtap2Authenticator>();

  const getHardwareAuthManager = (): HardwarePresenceAuthManager => {
    if (!hwManager) {
      hwManager = new HardwarePresenceAuthManager({
        dataDir: deps.dataPath,
        encryptedStore: deps.getEncryptedStore(),
        now,
      });
    }
    return hwManager;
  };

  const getSdJwtVault = (): SdJwtCredentialVault => {
    if (!sdJwtVault) {
      sdJwtVault = new SdJwtCredentialVault({
        dataDir: deps.dataPath,
        encryptedStore: deps.getEncryptedStore(),
        hardwareAuth: () => getHardwareAuthManager(),
        now,
      });
    }
    return sdJwtVault;
  };

  const getExternalConcierge = (): ExternalConcierge => {
    if (!externalConcierge) {
      externalConcierge = new ExternalConcierge({
        externalConciergeEnabled: false,
        sdJwtVault: getSdJwtVault(),
        hardwarePresenceAuth: getHardwareAuthManager(),
        now,
      });
    }
    return externalConcierge;
  };

  const ensureProbe = async (): Promise<HardwarePresenceProbeReport> => {
    if (!lastProbe) {
      lastProbe = await probeHardwarePresenceCapabilities({
        ...deps.hardwareProbeEnv,
        now,
      });
    }
    return lastProbe;
  };

  const getSnapshot = async (): Promise<HardwareAuthSdJwtSnapshotView> => {
    const locked = deps.isLocked();
    const handsOff = deps.config.value.handsOff === true;
    const probe = await ensureProbe();

    if (locked) {
      return {
        vaultLocked: true,
        handsOff,
        hardwareProbe: probe,
        rpId: "astra-navi.local",
        origin: "https://astra-navi.local",
        hardwareLockRequired: false,
        enrolledCount: 0,
        authenticators: [],
        activeElevations: [],
        recentAudit: [],
        credentials: [],
        lastPresentation: null,
        lastVerification: null,
        lastUpdatedAtMs: now().getTime(),
      };
    }

    const hwSnap = await getHardwareAuthManager().getSnapshot();
    const credentials = await getSdJwtVault().listCredentials();

    return {
      vaultLocked: false,
      handsOff,
      hardwareProbe: probe,
      rpId: hwSnap.rpId,
      origin: hwSnap.origin,
      hardwareLockRequired: hwSnap.hardwareLockRequired,
      enrolledCount: hwSnap.enrolledCount,
      authenticators: hwSnap.authenticators,
      activeElevations: hwSnap.activeElevations,
      recentAudit: hwSnap.recentAudit,
      credentials,
      lastPresentation,
      lastVerification,
      lastUpdatedAtMs: now().getTime(),
    };
  };

  const checkUnlocked = async (actionLabel: string): Promise<HardwareAuthSdJwtActionResult | null> => {
    if (deps.isLocked()) {
      return {
        ok: false,
        code: "VAULT_LOCKED",
        message: `Refused ${actionLabel}: encrypted vault is locked.`,
        snapshot: await getSnapshot(),
      };
    }
    return null;
  };

  const probeHardware = async (): Promise<HardwareAuthSdJwtActionResult> => {
    lastProbe = await probeHardwarePresenceCapabilities({
      ...deps.hardwareProbeEnv,
      now,
    });
    return {
      ok: true,
      code: "HARDWARE_PROBED",
      message: `OS hardware probe completed (${lastProbe.primaryMode}): ${lastProbe.summary}`,
      snapshot: await getSnapshot(),
    };
  };

  const enrollAuthenticator = async (
    request: HardwareAuthEnrollRequest = {},
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("enrolling WebAuthn L3 authenticator");
    if (lockErr) return lockErr;

    const mgr = getHardwareAuthManager();
    if (request.externalSubmission) {
      const res = await mgr.verifyAndEnrollRegistration(request.externalSubmission);
      return {
        ok: res.ok,
        code: res.ok ? "AUTHENTICATOR_ENROLLED" : (res.errorCode ?? "WEBAUTHN_MALFORMED"),
        message: res.reason,
        snapshot: await getSnapshot(),
      };
    }

    const alg: SupportedCoseAlg =
      request.alg === COSE_ALG_EDDSA || request.alg === COSE_ALG_ES256
        ? request.alg
        : COSE_ALG_ES256;
    const label =
      withoutSecrets(request.label ?? "Virtual CTAP2 WebAuthn L3 Key (ES256 + prf)")
        .trim()
        .slice(0, 120) || "Virtual CTAP2 WebAuthn L3 Key";
    const virtualAuth = new VirtualCtap2Authenticator({
      alg,
      label,
      prfSupported: request.prfSupported !== false,
    });
    const challenge = mgr.issueRegistrationChallenge();
    const submission = virtualAuth.createRegistration({ challenge, label });
    const res = await mgr.verifyAndEnrollRegistration(submission);
    if (res.ok && res.authenticator) {
      sessionVirtualAuthenticators.set(res.authenticator.credentialIdB64u, virtualAuth);
    }
    return {
      ok: res.ok,
      code: res.ok ? "AUTHENTICATOR_ENROLLED" : (res.errorCode ?? "WEBAUTHN_MALFORMED"),
      message: res.reason,
      snapshot: await getSnapshot(),
    };
  };

  const revokeAuthenticator = async (
    credentialIdB64u: string,
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("revoking WebAuthn authenticator");
    if (lockErr) return lockErr;

    const mgr = getHardwareAuthManager();
    const res = await mgr.revokeAuthenticator(credentialIdB64u);
    if (res.ok) {
      sessionVirtualAuthenticators.delete(credentialIdB64u);
    }
    return {
      ok: res.ok,
      code: res.ok ? "AUTHENTICATOR_REVOKED" : "WEBAUTHN_CREDENTIAL_UNKNOWN",
      message: res.reason,
      snapshot: await getSnapshot(),
    };
  };

  const setHardwareLock = async (required: boolean): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("updating fail-closed hardware lock policy");
    if (lockErr) return lockErr;

    const res = await getHardwareAuthManager().setHardwareLockRequired(required === true);
    return {
      ok: res.ok,
      code: res.ok ? "HARDWARE_LOCK_UPDATED" : "HARDWARE_LOCK_REQUIRES_AUTHENTICATOR",
      message: res.reason,
      snapshot: await getSnapshot(),
    };
  };

  const verifyPresence = async (
    request: HardwareAuthVerifyPresenceRequest = {},
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("verifying WebAuthn L3 hardware presence");
    if (lockErr) return lockErr;

    const mgr = getHardwareAuthManager();
    if (request.externalSubmission) {
      const res = await mgr.verifyAssertion(request.externalSubmission, {
        requirePrf: request.requirePrf === true,
      });
      res.derivedKey?.fill(0);
      return {
        ok: res.ok,
        code: res.ok ? "PRESENCE_VERIFIED" : (res.errorCode ?? "WEBAUTHN_INVALID_SIGNATURE"),
        message: res.reason,
        snapshot: await getSnapshot(),
        receipt: res.receipt ?? null,
      };
    }

    const snap = await mgr.getSnapshot();
    const targetId =
      request.credentialIdB64u?.trim() || snap.authenticators[0]?.credentialIdB64u || "";
    const virtualAuth = targetId ? sessionVirtualAuthenticators.get(targetId) : undefined;
    if (!virtualAuth) {
      return {
        ok: false,
        code: "WEBAUTHN_CREDENTIAL_UNKNOWN",
        message:
          "No active session CTAP2 authenticator found for local verification. Enroll a virtual CTAP2 key or supply an external WebAuthn assertion.",
        snapshot: await getSnapshot(),
      };
    }

    const purpose: WebAuthnPrfPurpose = request.purpose ?? "vault-unlock";
    const contextId = request.contextId?.trim() || "owner-vault";
    const challenge = mgr.issueAssertionChallenge({ purpose, contextId });
    const submission = virtualAuth.createAssertion({ challenge });
    const res = await mgr.verifyAssertion(submission, {
      requirePrf: request.requirePrf !== false && virtualAuth.prfSupported,
    });
    res.derivedKey?.fill(0);
    return {
      ok: res.ok,
      code: res.ok ? "PRESENCE_VERIFIED" : (res.errorCode ?? "WEBAUTHN_INVALID_SIGNATURE"),
      message: res.ok
        ? `${res.reason} PRF HKDF-SHA256 KEK fingerprint: ${(res.receipt?.prfDerivedKeyFingerprintSha256 ?? "none").slice(0, 16)}…`
        : res.reason,
      snapshot: await getSnapshot(),
      receipt: res.receipt ?? null,
    };
  };

  const issueCredential = async (
    request: SdJwtIssueCredentialRequest = {},
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("issuing RFC 9901 SD-JWT credential");
    if (lockErr) return lockErr;

    const alg: Rfc9901SigningAlg = request.alg === "EdDSA" ? "EdDSA" : "ES256";
    const claims =
      request.claims && Object.keys(request.claims).length > 0
        ? request.claims
        : SAMPLE_6CLAIM_CREDENTIAL;
    const label =
      request.label?.trim() || "Owner Identity & Membership Credential (6 Claims, RFC 9901)";
    const vct = request.vct?.trim() || "https://credentials.astra-navi.local/vct/owner-membership-v1";

    const { summary } = await getSdJwtVault().issueAndStoreCredential({
      label,
      vct,
      alg,
      claims,
      hardwareBound: request.hardwareBound === true,
    });

    return {
      ok: true,
      code: "CREDENTIAL_ISSUED",
      message: `Issued RFC 9901 ${summary.typ} (${summary.alg}, ${summary.claims.length} selective claims, ${summary.decoyDigestCount} decoys) encrypted in concierge-sdjwt-vault.enc.`,
      snapshot: await getSnapshot(),
    };
  };

  const previewDisclosure = async (
    request: SdJwtPreviewDisclosureRequest,
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("previewing SD-JWT selective disclosure");
    if (lockErr) return lockErr;

    const preview = await getSdJwtVault().previewSelectiveDisclosure({
      credentialId: request.credentialId,
      revealClaimNames: Array.isArray(request.revealClaimNames) ? request.revealClaimNames : [],
      audience: request.audience,
      nonce: request.nonce,
    });

    if (!preview) {
      return {
        ok: false,
        code: "SDJWT_CREDENTIAL_NOT_FOUND",
        message: "Selected SD-JWT credential not found in vault.",
        snapshot: await getSnapshot(),
        preview: null,
      };
    }

    return {
      ok: true,
      code: "DISCLOSURE_PREVIEW_READY",
      message: `Preview ready: sharing ${preview.sharedClaims.length} claim(s), withholding ${preview.withheldClaimNames.length} claim(s) (0 wire bytes).`,
      snapshot: await getSnapshot(),
      preview,
    };
  };

  const presentCredential = async (
    request: SdJwtPresentCredentialRequest,
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("presenting RFC 9901 SD-JWT credential");
    if (lockErr) return lockErr;

    const nonce = request.nonce?.trim() || `nonce_${randomBytes(12).toString("base64url")}`;
    const res = await getSdJwtVault().approveAndPresent({
      credentialId: request.credentialId,
      revealClaimNames: Array.isArray(request.revealClaimNames) ? request.revealClaimNames : [],
      audience: request.audience,
      nonce,
      hardwarePresenceReceiptId: request.hardwarePresenceReceiptId,
    });

    if (!res.ok || !res.presentation || !res.sdHash || !res.issuerPublicKeyPem || !res.wireLeakAudit) {
      return {
        ok: false,
        code: res.errorCode ?? "SDJWT_MALFORMED",
        message: res.reason,
        snapshot: await getSnapshot(),
        presentation: null,
      };
    }

    lastPresentation = {
      credentialId: request.credentialId,
      audience: res.audience ?? request.audience,
      nonce: res.nonce ?? nonce,
      sdHash: res.sdHash,
      presentation: res.presentation,
      issuerPublicKeyPem: res.issuerPublicKeyPem,
      revealedClaimNames: res.revealedClaimNames ?? [],
      withheldClaimNames: res.withheldClaimNames ?? [],
      revealedClaims: res.revealedClaims ?? {},
      wireLeakAudit: res.wireLeakAudit,
      presentedAt: now().toISOString(),
    };
    lastVerification = null;

    return {
      ok: true,
      code: "SDJWT_PRESENTED",
      message: res.reason,
      snapshot: await getSnapshot(),
      presentation: lastPresentation,
    };
  };

  const verifyPresentation = async (
    request: SdJwtVerifyPresentationRequest,
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("verifying RFC 9901 SD-JWT presentation");
    if (lockErr) return lockErr;

    const verification = getSdJwtVault().verifyPresentation({
      presentation: request.presentation,
      issuerPublicKeyPem: request.issuerPublicKeyPem,
      expectedAudience: request.expectedAudience,
      expectedNonce: request.expectedNonce,
      enforceReplayProtection: request.enforceReplayProtection,
    });
    lastVerification = verification;

    return {
      ok: verification.valid,
      code: verification.valid ? "SDJWT_VERIFIED" : (verification.errorCode ?? "SDJWT_MALFORMED"),
      message: verification.reason,
      snapshot: await getSnapshot(),
      verification,
    };
  };

  const deleteCredential = async (credentialId: string): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("deleting SD-JWT credential");
    if (lockErr) return lockErr;

    const deleted = await getSdJwtVault().deleteCredential(credentialId);
    if (deleted && lastPresentation?.credentialId === credentialId) {
      lastPresentation = null;
      lastVerification = null;
    }
    return {
      ok: deleted,
      code: deleted ? "CREDENTIAL_DELETED" : "SDJWT_CREDENTIAL_NOT_FOUND",
      message: deleted ? "Deleted SD-JWT credential from encrypted vault." : "Credential not found.",
      snapshot: await getSnapshot(),
    };
  };

  const runSelfTest = async (): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("running WebAuthn L3 & RFC 9901 SD-JWT self-test");
    if (lockErr) return lockErr;

    // Isolated in-memory verifier & authenticator so self-test mutates zero user state while
    // running 100% live node:crypto WebAuthn L3 + RFC 9901 SD-JWT proofs.
    const testMgr = new HardwarePresenceAuthManager({ now });
    const vAuth = new VirtualCtap2Authenticator({ alg: COSE_ALG_ES256, prfSupported: true });
    const regChallenge = testMgr.issueRegistrationChallenge();
    const regRes = await testMgr.verifyAndEnrollRegistration(
      vAuth.createRegistration({ challenge: regChallenge }),
    );
    await testMgr.setHardwareLockRequired(true);

    // Live UV=1 + prf KEK derivation
    const authCh1 = testMgr.issueAssertionChallenge({
      purpose: "vault-unlock",
      contextId: "selftest-vault",
    });
    const sub1 = vAuth.createAssertion({ challenge: authCh1 });
    const okAssert = await testMgr.verifyAssertion(sub1, { requirePrf: true });
    const kekFp1 = okAssert.receipt?.prfDerivedKeyFingerprintSha256 ?? "";
    okAssert.derivedKey?.fill(0);

    // Adversarial checks: replay, wrong origin, UV=0, hardware-lock passphrase bypass
    const replayRes = await testMgr.verifyAssertion(sub1, { requirePrf: true });
    const uvZeroCh = testMgr.issueAssertionChallenge({
      purpose: "vault-unlock",
      contextId: "selftest-vault",
    });
    const uvZeroRes = await testMgr.verifyAssertion(
      vAuth.createAssertion({ challenge: uvZeroCh, overrideFlags: AUTH_DATA_FLAG_UP }),
    );
    const bypassRes = await testMgr.evaluateAuthPolicy({
      action: "vault-unlock",
      method: "passphrase_fallback",
      passphraseVerified: true,
    });

    // Live RFC 9901 SD-JWT 6-claim minimal disclosure (only membership_tier revealed) + 0 leaks
    const issuerKeys = generateRfc9901KeyPair("ES256");
    const cred = issueRfc9901SdJwt({
      label: "SelfTest 6-Claim Identity",
      vct: "https://credentials.astra-navi.local/vct/selftest",
      claims: SAMPLE_6CLAIM_CREDENTIAL,
      issuerKeyPair: issuerKeys,
      now,
    });
    const nonce = `selftest_${randomBytes(12).toString("base64url")}`;
    const audience = "https://concierge.selftest.example";
    const built = buildRfc9901Presentation({
      credential: cred,
      revealClaimNames: ["membership_tier"],
      audience,
      nonce,
      now,
    });
    const leakAudit = built.presentation
      ? auditSdJwtWireLeakage(built.presentation, SAMPLE_6CLAIM_CREDENTIAL, ["membership_tier"])
      : { clean: false, leakedClaimNames: ["missing"], leakedValues: [] };
    const verified = built.presentation
      ? verifyRfc9901SdJwt({
          presentation: built.presentation,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: audience,
          expectedNonce: nonce,
          now,
        })
      : { valid: false, reason: "missing presentation" };
    const wrongAud = built.presentation
      ? verifyRfc9901SdJwt({
          presentation: built.presentation,
          issuerPublicKeyPem: issuerKeys.publicKeyPem,
          expectedAudience: "https://evil.relay.example",
          expectedNonce: nonce,
          now,
        })
      : { valid: true, reason: "skip" };

    const passed =
      regRes.ok &&
      okAssert.ok &&
      kekFp1.length === 64 &&
      !replayRes.ok &&
      replayRes.errorCode === "WEBAUTHN_CHALLENGE_REPLAYED" &&
      !uvZeroRes.ok &&
      uvZeroRes.errorCode === "WEBAUTHN_UV_REQUIRED" &&
      !bypassRes.allowed &&
      bypassRes.code === "HARDWARE_LOCK_BYPASS_REFUSED" &&
      built.ok &&
      leakAudit.clean &&
      verified.valid &&
      Object.keys(verified.claims ?? {}).length === 1 &&
      verified.claims?.["membership_tier"] === "platinum_verified" &&
      !wrongAud.valid &&
      wrongAud.errorCode === "SDJWT_KB_AUDIENCE_MISMATCH";

    return {
      ok: passed,
      code: passed ? "SELF_TEST_PASSED" : "SELF_TEST_FAILED",
      message: passed
        ? "Self-test PASS: WebAuthn L3 ES256+prf UV=1 verified, replay/UV=0/passphrase-bypass blocked, and RFC 9901 SD-JWT disclosed 1/6 claims with 0 wire leaks and kb+jwt aud check enforced."
        : "WebAuthn L3 & RFC 9901 SD-JWT self-test failed.",
      snapshot: await getSnapshot(),
    };
  };

  const releaseLockedCaches = (): void => {
    hwManager?.releaseLockedCaches();
    sdJwtVault?.releaseLockedCaches();
    lastPresentation = null;
    lastVerification = null;
    sessionVirtualAuthenticators.clear();
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "hardwareAuthSdJwt.snapshot": async () => getSnapshot(),
    "hardwareAuthSdJwt.probeHardware": async () => probeHardware(),
    "hardwareAuthSdJwt.enrollAuthenticator": async (params) =>
      enrollAuthenticator(params as HardwareAuthEnrollRequest),
    "hardwareAuthSdJwt.revokeAuthenticator": async (params) =>
      revokeAuthenticator(typeof params["credentialIdB64u"] === "string" ? params["credentialIdB64u"] : ""),
    "hardwareAuthSdJwt.setHardwareLock": async (params) =>
      setHardwareLock(params["required"] === true),
    "hardwareAuthSdJwt.verifyPresence": async (params) =>
      verifyPresence(params as HardwareAuthVerifyPresenceRequest),
    "hardwareAuthSdJwt.issueCredential": async (params) =>
      issueCredential(params as SdJwtIssueCredentialRequest),
    "hardwareAuthSdJwt.previewDisclosure": async (params) =>
      previewDisclosure(params as unknown as SdJwtPreviewDisclosureRequest),
    "hardwareAuthSdJwt.presentCredential": async (params) =>
      presentCredential(params as unknown as SdJwtPresentCredentialRequest),
    "hardwareAuthSdJwt.verifyPresentation": async (params) =>
      verifyPresentation(params as unknown as SdJwtVerifyPresentationRequest),
    "hardwareAuthSdJwt.deleteCredential": async (params) =>
      deleteCredential(typeof params["credentialId"] === "string" ? params["credentialId"] : ""),
    "hardwareAuthSdJwt.runSelfTest": async () => runSelfTest(),
  });

  // Ensure helper isn't marked unused if someone inspects cold-boot defaults
  void defaultUnprobedReport;

  return {
    getHardwareAuthManager,
    getSdJwtVault,
    getExternalConcierge,
    getSnapshot,
    probeHardware,
    enrollAuthenticator,
    revokeAuthenticator,
    setHardwareLock,
    verifyPresence,
    issueCredential,
    previewDisclosure,
    presentCredential,
    verifyPresentation,
    deleteCredential,
    runSelfTest,
    releaseLockedCaches,
    buildRpcHandlers,
  };
}
