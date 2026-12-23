export declare const DEFAULT_REQUIRED_CI_CHECKS: readonly string[];

export interface CommitCheckRunFailure {
  name: string;
  conclusion: string;
  htmlUrl: string | null;
}

export interface CommitCheckRunsVerdict {
  status: "pass" | "pending" | "fail";
  passed: string[];
  pending: string[];
  missing: string[];
  failed: CommitCheckRunFailure[];
  summary: string;
}

export declare function evaluateCommitCheckRuns(
  checkRuns: readonly Record<string, unknown>[],
  requiredChecks?: readonly string[],
): CommitCheckRunsVerdict;

export declare function fetchCommitCheckRuns(opts: {
  repo: string;
  sha: string;
  token?: string;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown>[]>;

export declare function waitForCommitCiGate(opts: {
  repo: string;
  sha: string;
  token?: string;
  requiredChecks?: readonly string[];
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowMs?: () => number;
}): Promise<CommitCheckRunsVerdict>;
