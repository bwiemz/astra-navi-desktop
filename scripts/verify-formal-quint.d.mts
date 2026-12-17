export interface QuintSpecResult {
  readonly id: string;
  readonly file: string;
  readonly specSha256: string;
  readonly traceDigestSha256: string;
  readonly tracesRun: number;
  readonly unitTestsPassed: number;
  readonly violations: number;
}

export interface QuintVerificationReport {
  readonly ok: boolean;
  readonly quintVersion: string;
  readonly backend: string;
  readonly jvmRequired: boolean;
  readonly specsVerified: number;
  readonly totalSimulationTraces: number;
  readonly totalUnitTestsPassed: number;
  readonly totalViolations: number;
  readonly specs: readonly QuintSpecResult[];
}

export function verifyFormalQuint(options?: {
  readonly repoRoot?: string;
  readonly maxSamplesPerSpec?: number;
  readonly maxSteps?: number;
}): Promise<QuintVerificationReport>;
