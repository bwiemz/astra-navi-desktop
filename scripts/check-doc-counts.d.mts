export interface LiveDocCounts {
  /** `tests/*.test.ts` Vitest unit files. */
  unit: number;
  /** `tests/e2e/**\/*.e2e.ts` E2E files. */
  e2e: number;
  /** `plugins/<dir>/` holding both `manifest.json` and `manifest.sig`. */
  plugins: number;
}

export interface CitedRepoPath {
  path: string;
  line: number;
  claimId: string | null;
}

export interface DocCountsReport {
  ok: boolean;
  rootDir: string;
  counts: LiveDocCounts;
  claimsPathsChecked: number;
  wroteReadme: boolean;
  failures: string[];
}

export interface CheckDocCountsOptions {
  rootDir?: string;
  /** Refresh README.md `<!-- counts:<key> -->` markers before checking. */
  write?: boolean;
}

export const COUNT_KEYS: readonly ["unit", "e2e", "plugins"];
export const COUNT_SCANNED_DOCS: readonly string[];

export function formatCount(n: number): string;
export function computeLiveCounts(rootDir?: string): Promise<LiveDocCounts>;
export function applyCountMarkers(markdown: string, counts: Record<string, number>): string;
export function checkCountMarkers(markdown: string, counts: Record<string, number>): string[];
export function findContradictingCounts(
  docName: string,
  markdown: string,
  counts: LiveDocCounts,
): string[];
export function extractCitedRepoPaths(markdown: string, repoDirs: Set<string>): CitedRepoPath[];
export function checkDocCounts(options?: CheckDocCountsOptions): Promise<DocCountsReport>;
