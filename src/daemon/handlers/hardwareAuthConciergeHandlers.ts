import { randomBytes } from "node:crypto";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { ExternalConcierge } from "../../core/externalConcierge.ts";
import {
  HardwarePresenceAuthManager,
  probeHardwarePresenceCapabilities,
  runLinuxUsbFido2Assertion,
  runLinuxUsbFido2Registration,
  type HardwareLockPolicyDecision,
  type HardwarePresenceProbeReport,
  type HardwareProbeEnv,
  type WebAuthnAssertionResult,
  type WebAuthnAssertionSubmission,
  type WebAuthnRegistrationSubmission,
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
  HardwareAuthBeginAssertionRequest,
  HardwareAuthBeginRegistrationRequest,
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
  beginRegistration(request?: HardwareAuthBeginRegistrationRequest): Promise<HardwareAuthSdJwtActionResult>;
  beginAssertion(request?: HardwareAuthBeginAssertionRequest): Promise<HardwareAuthSdJwtActionResult>;
  enrollAuthenticator(request?: HardwareAuthEnrollRequest): Promise<HardwareAuthSdJwtActionResult>;
  revokeAuthenticator(credentialIdB64u: string): Promise<HardwareAuthSdJwtActionResult>;
  setHardwareLock(required: boolean): Promise<HardwareAuthSdJwtActionResult>;
  verifyPresence(request?: HardwareAuthVerifyPresenceRequest): Promise<HardwareAuthSdJwtActionResult>;
  evaluateVaultUnlockGate(input: {
    readonly receiptId?: string;
    readonly passphraseVerified?: boolean;
  }): Promise<HardwareLockPolicyDecision>;
  evaluateHighImpactApprovalGate(input: {
    readonly approvalId: string;
    readonly receiptId?: string;
    readonly method?: "webauthn_uv_proof" | "passphrase_fallback" | "software_prompt";
    readonly passphraseVerified?: boolean;
  }): Promise<HardwareLockPolicyDecision>;
  verifyHardwareUnlockAssertion(
    submission: WebAuthnAssertionSubmission,
    options?: { readonly requirePrf?: boolean },
  ): Promise<WebAuthnAssertionResult>;
  hasActiveHardwareApprovalOrUnlockedPolicy(approvalId: string): Promise<boolean>;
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
        hardwareEnrollmentAvailable: probe.hardwareReady,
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
      hardwareEnrollmentAvailable: probe.hardwareReady,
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

  const actionResult = async (
    ok: boolean,
    code: string,
    message: string,
    extra: Partial<HardwareAuthSdJwtActionResult> = {},
  ): Promise<HardwareAuthSdJwtActionResult> => ({
    ok,
    code,
    message,
    snapshot: await getSnapshot(),
    ...extra,
  });

  const checkUnlocked = async (actionLabel: string): Promise<HardwareAuthSdJwtActionResult | null> =>
    deps.isLocked()
      ? actionResult(false, "VAULT_LOCKED", `Refused ${actionLabel}: encrypted vault is locked.`)
      : null;

  const probeHardware = async (): Promise<HardwareAuthSdJwtActionResult> => {
    lastProbe = await probeHardwarePresenceCapabilities({ ...deps.hardwareProbeEnv, now });
    return actionResult(
      true,
      "HARDWARE_PROBED",
      `OS hardware probe completed (${lastProbe.primaryMode}): ${lastProbe.summary}`,
    );
  };

  const firstDetectedUsbFido2Path = async (): Promise<string | null> => {
    const probe = await ensureProbe();
    return (
      probe.capabilities.find((c) => c.kind === "fido2" && c.availability === "available")
        ?.devicePaths?.[0] ?? null
    );
  };

  const beginRegistration = async (
    request: HardwareAuthBeginRegistrationRequest = {},
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("starting WebAuthn L3 hardware registration");
    if (lockErr) return lockErr;
    const challenge = getHardwareAuthManager().issueRegistrationChallenge({
      ...(request.expectedOrigin ? { expectedOrigin: request.expectedOrigin } : {}),
    });
    return actionResult(
      true,
      "REGISTRATION_CHALLENGE_ISSUED",
      "Issued single-use WebAuthn L3 registration challenge for physical authenticator.",
      { challenge },
    );
  };

  const beginAssertion = async (
    request: HardwareAuthBeginAssertionRequest = {},
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("starting WebAuthn L3 hardware assertion");
    if (lockErr) return lockErr;
    const mgr = getHardwareAuthManager();
    const snap = await mgr.getSnapshot();
    if (snap.enrolledCount === 0) {
      return actionResult(
        false,
        "WEBAUTHN_CREDENTIAL_UNKNOWN",
        "No physical hardware authenticator is enrolled in this vault.",
        { challenge: null, allowCredentialIds: [] },
      );
    }
    const challenge = mgr.issueAssertionChallenge({
      purpose: request.purpose ?? "vault-unlock",
      contextId: request.contextId?.trim() || "owner-vault",
      ...(request.expectedOrigin ? { expectedOrigin: request.expectedOrigin } : {}),
    });
    return actionResult(
      true,
      "ASSERTION_CHALLENGE_ISSUED",
      "Issued single-use WebAuthn L3 assertion challenge.",
      { challenge, allowCredentialIds: snap.authenticators.map((a) => a.credentialIdB64u) },
    );
  };

  const enrollAuthenticator = async (
    request: HardwareAuthEnrollRequest = {},
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("enrolling WebAuthn L3 authenticator");
    if (lockErr) return lockErr;
    const mgr = getHardwareAuthManager();
    if (request.externalSubmission) {
      const res = await mgr.completeRegistration(request.externalSubmission);
      return actionResult(
        res.ok,
        res.ok ? "AUTHENTICATOR_ENROLLED" : (res.errorCode ?? "WEBAUTHN_MALFORMED"),
        res.reason,
      );
    }
    const usbDevicePath = request.usbFido2DevicePath?.trim() || (await firstDetectedUsbFido2Path());
    if (usbDevicePath) {
      const challenge = mgr.issueRegistrationChallenge();
      const label =
        withoutSecrets(request.label ?? `USB FIDO2 Security Key (${usbDevicePath})`)
          .trim()
          .slice(0, 120) || "USB FIDO2 Security Key";
      const usbRes = await runLinuxUsbFido2Registration({
        challenge,
        devicePath: usbDevicePath,
        label,
        runCommand: deps.hardwareProbeEnv?.runCommand,
      });
      if (!usbRes.ok) return actionResult(false, usbRes.errorCode, usbRes.reason);
      const enrolled = await mgr.completeRegistration(usbRes.submission);
      return actionResult(
        enrolled.ok,
        enrolled.ok ? "AUTHENTICATOR_ENROLLED" : (enrolled.errorCode ?? "WEBAUTHN_MALFORMED"),
        enrolled.reason,
      );
    }
    return actionResult(
      false,
      "HARDWARE_AUTHENTICATOR_UNAVAILABLE",
      "No physical hardware authenticator available on this system — local passphrase unlock remains active.",
    );
  };

  const revokeAuthenticator = async (
    credentialIdB64u: string,
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("revoking WebAuthn authenticator");
    if (lockErr) return lockErr;
    const res = await getHardwareAuthManager().revokeAuthenticator(credentialIdB64u);
    return actionResult(
      res.ok,
      res.ok ? "AUTHENTICATOR_REVOKED" : "WEBAUTHN_CREDENTIAL_UNKNOWN",
      res.reason,
    );
  };

  const setHardwareLock = async (required: boolean): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("updating fail-closed hardware lock policy");
    if (lockErr) return lockErr;
    const res = await getHardwareAuthManager().setHardwareLockRequired(required === true);
    return actionResult(
      res.ok,
      res.ok ? "HARDWARE_LOCK_UPDATED" : "HARDWARE_LOCK_REQUIRES_AUTHENTICATOR",
      res.reason,
    );
  };

  const verifyPresence = async (
    request: HardwareAuthVerifyPresenceRequest = {},
  ): Promise<HardwareAuthSdJwtActionResult> => {
    const lockErr = await checkUnlocked("verifying WebAuthn L3 hardware presence");
    if (lockErr) return lockErr;

    const mgr = getHardwareAuthManager();
    const formatPresenceResult = async (res: WebAuthnAssertionResult) => {
      res.derivedKey?.fill(0);
      const fp = res.receipt?.prfDerivedKeyFingerprintSha256;
      return actionResult(
        res.ok,
        res.ok ? "PRESENCE_VERIFIED" : (res.errorCode ?? "WEBAUTHN_INVALID_SIGNATURE"),
        res.ok && fp ? `${res.reason} PRF HKDF-SHA256 KEK fingerprint: ${fp.slice(0, 16)}…` : res.reason,
        { receipt: res.receipt ?? null },
      );
    };

    if (request.externalSubmission) {
      return formatPresenceResult(
        await mgr.verifyAssertion(request.externalSubmission, {
          requirePrf: request.requirePrf === true,
        }),
      );
    }

    const snap = await mgr.getSnapshot();
    const targetAuth = request.credentialIdB64u?.trim()
      ? snap.authenticators.find((a) => a.credentialIdB64u === request.credentialIdB64u?.trim())
      : snap.authenticators[0];
    const usbDevicePath =
      targetAuth?.transport === "usb_fido2"
        ? request.usbFido2DevicePath?.trim() || (await firstDetectedUsbFido2Path())
        : null;

    if (targetAuth && usbDevicePath) {
      const challenge = mgr.issueAssertionChallenge({
        purpose: request.purpose ?? "vault-unlock",
        contextId: request.contextId?.trim() || "owner-vault",
      });
      const usbAssert = await runLinuxUsbFido2Assertion({
        challenge,
        credentialIdB64u: targetAuth.credentialIdB64u,
        devicePath: usbDevicePath,
        runCommand: deps.hardwareProbeEnv?.runCommand,
      });
      if (!usbAssert.ok) return actionResult(false, usbAssert.errorCode, usbAssert.reason);
      return formatPresenceResult(
        await mgr.verifyAssertion(usbAssert.submission, {
          requirePrf: request.requirePrf === true && targetAuth.prfEnabled,
        }),
      );
    }

    return actionResult(
      false,
      "HARDWARE_AUTHENTICATOR_UNAVAILABLE",
      "No WebAuthn L3 hardware assertion supplied and no physical USB FIDO2 key detected.",
    );
  };

  const evaluateVaultUnlockGate = async (input: {
    readonly receiptId?: string;
    readonly passphraseVerified?: boolean;
  }): Promise<HardwareLockPolicyDecision> => {
    const mgr = getHardwareAuthManager();
    if (input.receiptId) {
      return mgr.evaluateAuthPolicy({
        action: "vault-unlock",
        method: "webauthn_uv_proof",
        receiptId: input.receiptId,
        expectedContextId: "owner-vault",
      });
    }
    return mgr.evaluateAuthPolicy({
      action: "vault-unlock",
      method: "passphrase_fallback",
      passphraseVerified: input.passphraseVerified === true,
    });
  };

  const evaluateHighImpactApprovalGate = async (input: {
    readonly approvalId: string;
    readonly receiptId?: string;
    readonly method?: "webauthn_uv_proof" | "passphrase_fallback" | "software_prompt";
    readonly passphraseVerified?: boolean;
  }): Promise<HardwareLockPolicyDecision> => {
    const mgr = getHardwareAuthManager();
    if (input.receiptId || input.method === "webauthn_uv_proof") {
      return mgr.evaluateAuthPolicy({
        action: "approval-elevation",
        method: "webauthn_uv_proof",
        receiptId: input.receiptId,
        expectedContextId: input.approvalId,
      });
    }
    return mgr.evaluateAuthPolicy({
      action: "approval-elevation",
      method: input.method ?? "software_prompt",
      passphraseVerified: input.passphraseVerified === true,
    });
  };

  const verifyHardwareUnlockAssertion = async (
    submission: WebAuthnAssertionSubmission,
    options: { readonly requirePrf?: boolean } = {},
  ): Promise<WebAuthnAssertionResult> => {
    const mgr = getHardwareAuthManager();
    return mgr.verifyAssertion(submission, options);
  };

  const hasActiveHardwareApprovalOrUnlockedPolicy = async (
    approvalId: string,
  ): Promise<boolean> => {
    const mgr = getHardwareAuthManager();
    const snap = await mgr.getSnapshot();
    if (!snap.hardwareLockRequired || snap.enrolledCount === 0) return true;
    const matching = snap.activeElevations.find(
      (e) =>
        e.purpose === "approval-elevation" &&
        e.userVerified &&
        e.userPresent &&
        (e.contextId === approvalId || e.contextId === "high-impact-approval"),
    );
    if (!matching) {
      await mgr.evaluateAuthPolicy({
        action: "approval-elevation",
        method: "software_prompt",
      });
      return false;
    }
    const decision = await mgr.evaluateAuthPolicy({
      action: "approval-elevation",
      method: "webauthn_uv_proof",
      receiptId: matching.receiptId,
      expectedContextId: matching.contextId,
    });
    return decision.allowed;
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
    const lockErr = await checkUnlocked("running WebAuthn L3 policy & RFC 9901 SD-JWT self-test");
    if (lockErr) return lockErr;

    // Isolated in-memory verifier verifying real fail-closed WebAuthn policy (zero virtual
    // authenticators!) + live node:crypto RFC 9901 SD-JWT selective disclosure proofs.
    const testMgr = new HardwarePresenceAuthManager({ now });
    const regChallenge = testMgr.issueRegistrationChallenge();
    const rejectedVirtual = await testMgr.completeRegistration({
      challengeId: regChallenge.challengeId,
      label: "Rejected Software Virtual Key",
      transport: "virtual_ctap2" as unknown as WebAuthnRegistrationSubmission["transport"],
      clientDataJSONB64u: "e30",
      authenticatorDataB64u: "AA",
    });
    const lockWithoutHw = await testMgr.setHardwareLockRequired(true);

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
      !rejectedVirtual.ok &&
      rejectedVirtual.errorCode === "VIRTUAL_AUTHENTICATOR_FORBIDDEN" &&
      !lockWithoutHw.ok &&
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
        ? "Self-test PASS: virtual_ctap2 enrollment rejected fail-closed (VIRTUAL_AUTHENTICATOR_FORBIDDEN), hardware lock requires real hardware enrollment, and RFC 9901 SD-JWT disclosed 1/6 claims with 0 wire leaks and kb+jwt aud check enforced."
        : "Hardware Auth policy & RFC 9901 SD-JWT self-test failed.",
      snapshot: await getSnapshot(),
    };
  };

  const releaseLockedCaches = (): void => {
    hwManager?.releaseLockedCaches();
    sdJwtVault?.releaseLockedCaches();
    lastPresentation = null;
    lastVerification = null;
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "hardwareAuthSdJwt.snapshot": async () => getSnapshot(),
    "hardwareAuthSdJwt.probeHardware": async () => probeHardware(),
    "hardwareAuthSdJwt.beginRegistration": async (p) => beginRegistration(p as HardwareAuthBeginRegistrationRequest),
    "hardwareAuthSdJwt.beginAssertion": async (p) => beginAssertion(p as HardwareAuthBeginAssertionRequest),
    "hardwareAuthSdJwt.enrollAuthenticator": async (p) => enrollAuthenticator(p as HardwareAuthEnrollRequest),
    "hardwareAuthSdJwt.completeRegistration": async (p) => enrollAuthenticator(p as HardwareAuthEnrollRequest),
    "hardwareAuthSdJwt.revokeAuthenticator": async (p) =>
      revokeAuthenticator(typeof p["credentialIdB64u"] === "string" ? p["credentialIdB64u"] : ""),
    "hardwareAuthSdJwt.setHardwareLock": async (p) => setHardwareLock(p["required"] === true),
    "hardwareAuthSdJwt.verifyPresence": async (p) => verifyPresence(p as HardwareAuthVerifyPresenceRequest),
    "hardwareAuthSdJwt.evaluateVaultUnlockGate": async (p) =>
      evaluateVaultUnlockGate({
        ...(typeof p["receiptId"] === "string" ? { receiptId: p["receiptId"] } : {}),
        passphraseVerified: p["passphraseVerified"] === true,
      }),
    "hardwareAuthSdJwt.evaluateApprovalGate": async (p) =>
      evaluateHighImpactApprovalGate({
        approvalId: typeof p["approvalId"] === "string" ? p["approvalId"] : "high-impact-approval",
        ...(typeof p["receiptId"] === "string" ? { receiptId: p["receiptId"] } : {}),
        ...(typeof p["method"] === "string"
          ? { method: p["method"] as "webauthn_uv_proof" | "passphrase_fallback" | "software_prompt" }
          : {}),
        passphraseVerified: p["passphraseVerified"] === true,
      }),
    "hardwareAuthSdJwt.issueCredential": async (p) => issueCredential(p as SdJwtIssueCredentialRequest),
    "hardwareAuthSdJwt.previewDisclosure": async (p) =>
      previewDisclosure(p as unknown as SdJwtPreviewDisclosureRequest),
    "hardwareAuthSdJwt.presentCredential": async (p) =>
      presentCredential(p as unknown as SdJwtPresentCredentialRequest),
    "hardwareAuthSdJwt.verifyPresentation": async (p) =>
      verifyPresentation(p as unknown as SdJwtVerifyPresentationRequest),
    "hardwareAuthSdJwt.deleteCredential": async (p) =>
      deleteCredential(typeof p["credentialId"] === "string" ? p["credentialId"] : ""),
    "hardwareAuthSdJwt.runSelfTest": async () => runSelfTest(),
  });

  return {
    getHardwareAuthManager, getSdJwtVault, getExternalConcierge, getSnapshot, probeHardware,
    beginRegistration, beginAssertion, enrollAuthenticator, revokeAuthenticator, setHardwareLock,
    verifyPresence, evaluateVaultUnlockGate, evaluateHighImpactApprovalGate,
    verifyHardwareUnlockAssertion, hasActiveHardwareApprovalOrUnlockedPolicy, issueCredential,
    previewDisclosure, presentCredential, verifyPresentation, deleteCredential, runSelfTest,
    releaseLockedCaches, buildRpcHandlers,
  };
}
