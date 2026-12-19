import type {
  HardwareAuthAuditEntry,
  HardwarePresenceProbeReport,
  SupportedCoseAlg,
  WebAuthnAssertionSubmission,
  WebAuthnElevationReceipt,
  WebAuthnPrfPurpose,
  WebAuthnRegistrationSubmission,
} from "../core/hardwarePresenceAuth.ts";
import type {
  Rfc9901SigningAlg,
  Rfc9901VerificationResult,
  Rfc9901WireLeakAudit,
  SdJwtDisclosurePreview,
  StoredSdJwtCredentialSummary,
} from "../core/sdJwtConcierge.ts";

/**
 * Shared IPC contract for Roadmap v8 Phase `v8.0` Track 2 Workbench
 * *Credentials & Presence* (`WebAuthn L3 prf` + TPM/Enclave/FIDO2 + RFC 9901 SD-JWT).
 */

export const HARDWARE_AUTH_SDJWT_IPC_CHANNELS = {
  snapshot: "hardware-auth-sdjwt:snapshot",
  probeHardware: "hardware-auth-sdjwt:probe-hardware",
  enrollAuthenticator: "hardware-auth-sdjwt:enroll-authenticator",
  revokeAuthenticator: "hardware-auth-sdjwt:revoke-authenticator",
  setHardwareLock: "hardware-auth-sdjwt:set-hardware-lock",
  verifyPresence: "hardware-auth-sdjwt:verify-presence",
  issueCredential: "hardware-auth-sdjwt:issue-credential",
  previewDisclosure: "hardware-auth-sdjwt:preview-disclosure",
  presentCredential: "hardware-auth-sdjwt:present-credential",
  verifyPresentation: "hardware-auth-sdjwt:verify-presentation",
  deleteCredential: "hardware-auth-sdjwt:delete-credential",
  runSelfTest: "hardware-auth-sdjwt:run-self-test",
} as const;

export interface HardwareAuthenticatorView {
  readonly credentialIdB64u: string;
  readonly label: string;
  readonly transport: "platform_tpm" | "platform_enclave" | "usb_fido2" | "virtual_ctap2";
  readonly coseAlg: SupportedCoseAlg;
  readonly aaguidHex: string;
  readonly signCount: number;
  readonly prfEnabled: boolean;
  readonly userVerifiedEnrolled: boolean;
  readonly rpId: string;
  readonly origin: string;
  readonly enrolledAt: string;
  readonly lastUsedAt: string | null;
}

export interface LastPresentedSdJwtView {
  readonly credentialId: string;
  readonly audience: string;
  readonly nonce: string;
  readonly sdHash: string;
  readonly presentation: string;
  readonly issuerPublicKeyPem: string;
  readonly revealedClaimNames: readonly string[];
  readonly withheldClaimNames: readonly string[];
  readonly revealedClaims: Readonly<Record<string, unknown>>;
  readonly wireLeakAudit: Rfc9901WireLeakAudit;
  readonly presentedAt: string;
}

export interface HardwareAuthSdJwtSnapshotView {
  readonly vaultLocked: boolean;
  readonly handsOff: boolean;
  readonly hardwareProbe: HardwarePresenceProbeReport;
  readonly rpId: string;
  readonly origin: string;
  readonly hardwareLockRequired: boolean;
  readonly enrolledCount: number;
  readonly authenticators: readonly HardwareAuthenticatorView[];
  readonly activeElevations: readonly WebAuthnElevationReceipt[];
  readonly recentAudit: readonly HardwareAuthAuditEntry[];
  readonly credentials: readonly StoredSdJwtCredentialSummary[];
  readonly lastPresentation: LastPresentedSdJwtView | null;
  readonly lastVerification: Rfc9901VerificationResult | null;
  readonly lastUpdatedAtMs: number;
}

export interface HardwareAuthEnrollRequest {
  readonly label?: string;
  readonly alg?: SupportedCoseAlg;
  readonly prfSupported?: boolean;
  /** Optional external WebAuthn L3 browser/platform registration ceremony payload. */
  readonly externalSubmission?: WebAuthnRegistrationSubmission;
}

export interface HardwareAuthVerifyPresenceRequest {
  readonly credentialIdB64u?: string;
  readonly purpose?: WebAuthnPrfPurpose;
  readonly contextId?: string;
  readonly requirePrf?: boolean;
  /** Optional external WebAuthn L3 browser/platform assertion ceremony payload. */
  readonly externalSubmission?: WebAuthnAssertionSubmission;
}

export interface SdJwtIssueCredentialRequest {
  readonly preset?: "identity_membership_6claim";
  readonly label?: string;
  readonly vct?: string;
  readonly alg?: Rfc9901SigningAlg;
  readonly hardwareBound?: boolean;
  readonly claims?: Readonly<Record<string, unknown>>;
}

export interface SdJwtPreviewDisclosureRequest {
  readonly credentialId: string;
  readonly revealClaimNames: readonly string[];
  readonly audience: string;
  readonly nonce?: string;
}

export interface SdJwtPresentCredentialRequest {
  readonly credentialId: string;
  readonly revealClaimNames: readonly string[];
  readonly audience: string;
  readonly nonce?: string;
  readonly hardwarePresenceReceiptId?: string;
}

export interface SdJwtVerifyPresentationRequest {
  readonly presentation: string;
  readonly issuerPublicKeyPem: string;
  readonly expectedAudience: string;
  readonly expectedNonce: string;
  readonly enforceReplayProtection?: boolean;
}

export interface HardwareAuthSdJwtActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: HardwareAuthSdJwtSnapshotView;
  readonly preview?: SdJwtDisclosurePreview | null;
  readonly presentation?: LastPresentedSdJwtView | null;
  readonly verification?: Rfc9901VerificationResult | null;
  readonly receipt?: WebAuthnElevationReceipt | null;
}

export interface HardwareAuthSdJwtWorkbenchBridge {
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
}
