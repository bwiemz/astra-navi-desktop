export interface GooglePlayServiceAccountCredentials {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

export interface PublishAndroidBundleOptions {
  aabPath: string;
  packageName?: string;
  track?: "internal" | "alpha" | "beta" | "production" | string;
  status?: "draft" | "completed" | "inProgress" | "halted" | string;
  releaseName?: string;
  serviceAccount: unknown;
  dryRun?: boolean;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface PublishAndroidBundleResult {
  ok: boolean;
  dryRun: boolean;
  packageName: string;
  track: string;
  status: string;
  editId?: string;
  versionCode?: number;
  aabBytes: number;
}

export function parseServiceAccountCredentials(raw: unknown): GooglePlayServiceAccountCredentials;
export function buildServiceAccountJwt(
  credentials: GooglePlayServiceAccountCredentials,
  nowEpochSeconds?: number,
): string;
export function publishAndroidBundle(
  options: PublishAndroidBundleOptions,
): Promise<PublishAndroidBundleResult>;
