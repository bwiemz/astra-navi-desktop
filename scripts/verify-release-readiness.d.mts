export interface SigningEnvironmentHooksStatus {
  windowsConfigured: boolean;
  windowsProviders: {
    azureTrustedSigning: boolean;
    signPath: boolean;
    pfx: boolean;
  };
  macConfigured: boolean;
  macHooks: {
    signingIdentity: boolean;
    notarizeApiKey: boolean;
    notarizeAppleId: boolean;
    notarizeKeychain: boolean;
  };
}

export interface ReleaseReadinessCheck {
  id: string;
  ok: boolean;
  detail: string;
  failures: string[];
  meta?: Record<string, unknown>;
}

export interface ReleaseReadinessReport {
  ok: boolean;
  passed: number;
  total: number;
  rootDir: string;
  checks: ReleaseReadinessCheck[];
}

export interface VerifyReleaseReadinessOptions {
  rootDir?: string;
  env?: Record<string, string | undefined>;
  requireBuildOutput?: boolean;
  requireSigningEnv?: boolean;
}

export function inspectSigningEnvironmentHooks(
  env?: Record<string, string | undefined>,
): SigningEnvironmentHooksStatus;

export function verifyReleaseReadiness(
  options?: VerifyReleaseReadinessOptions,
): Promise<ReleaseReadinessReport>;
