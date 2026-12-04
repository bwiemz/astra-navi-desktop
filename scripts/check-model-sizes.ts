import { pathToFileURL } from "node:url";
import { ocrDownloads } from "../src/core/bootstrap.ts";
import {
  HUB_MODEL_PINS,
  type HubPinnedFile,
  type HubPinnedRepo,
} from "../src/core/hubModelPins.ts";
import { listCatalogDownloadAssets, type CatalogDownloadAsset } from "../src/core/models.ts";
import { describePin, type PinnedDigest } from "../src/core/pinnedDigest.ts";

/**
 * Checks every model file the app downloads by default against its publisher's own public
 * metadata, with no account and nothing about the person running it sent along:
 * - the catalog GGUF files (brains, MoE, vision model and projector): the size declared in
 *   `models.ts`, and the pinned SHA-256 against Hugging Face's `X-Linked-ETag` header for the
 *   commit-pinned URL (the SHA-256 of an LFS file);
 * - the OCR files: the pinned digest against the same header (for the dictionary, a plain git
 *   file, that header is its git blob id);
 * - the transformers.js models (`hubModelPins.ts`): every pinned file's digest and size
 *   against the file tree Hugging Face lists for the pinned commit
 *   (`/api/models/<repo>/tree/<revision>?recursive=true`).
 *
 * `--print-hub-pins <repo>...` prints a fresh `hubModelPins.ts` for those repositories at the
 * current commit of their `main` branch, from the same file tree.
 */

export interface CatalogSizeCheckResult {
  asset: CatalogDownloadAsset;
  ok: boolean;
  actualBytes: number | null;
  status: number | null;
  diffRatio: number | null;
  /** The publisher's digest for the URL (Hugging Face `X-Linked-ETag`), when it sent one. */
  remoteDigest: string | null;
  /** The URL is pinned to a commit and the publisher's digest equals the pinned SHA-256. */
  digestOk: boolean;
  error?: string;
}

export interface CheckCatalogSizesOptions {
  fetchImpl?: typeof fetch;
  /** Maximum allowed relative drift between declared `sizeBytes` and remote `Content-Length` (default 0.5%). */
  maxDiffRatio?: number;
  timeoutMs?: number;
  /** Maximum retry attempts per asset for transient 429/5xx/network errors (default 3). */
  maxAttempts?: number;
  /** Base backoff delay between retries in ms (default 300ms). */
  retryBaseDelayMs?: number;
}

function parsePositiveHeaderInt(header: string | null): number | null {
  if (!header) return null;
  const parsed = Number(header.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = /\/(\d+)\s*$/.exec(header.trim());
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/** Parses an HTTP `Retry-After` header (delta seconds or HTTP date) into ms, clamped to [0, 15_000]. */
function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(15_000, Math.max(0, Number(trimmed) * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(15_000, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

/** `"abc…"` or `W/"abc…"` → `abc…` (lowercase), or null. */
function parseEtag(header: string | null): string | null {
  if (!header) return null;
  const match = /^(?:W\/)?"?([A-Fa-f0-9]{40}|[A-Fa-f0-9]{64})"?$/.exec(header.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

/** True when a Hugging Face `resolve` URL names a commit (40 hex), not a branch. */
export function isCommitPinnedUrl(url: string): boolean {
  return /\/resolve\/[a-f0-9]{40}\//.test(url);
}

async function probeRemoteSizeOnce(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{
  status: number;
  actualBytes: number | null;
  retryable: boolean;
  retryAfterMs?: number | null;
  remoteDigest?: string | null;
}> {
  // First try manual-redirect HEAD so Hugging Face's `x-linked-size` header answers in 1 hop
  // without chasing CDN/LFS redirects.
  const manualRes = await fetchImpl(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const linkedSize = parsePositiveHeaderInt(manualRes.headers.get("x-linked-size"));
  const remoteDigest = parseEtag(manualRes.headers.get("x-linked-etag"));
  if (linkedSize !== null && (manualRes.ok || (manualRes.status >= 300 && manualRes.status < 400))) {
    return { status: manualRes.status, actualBytes: linkedSize, retryable: false, remoteDigest };
  }
  if (manualRes.ok) {
    const directLen = parsePositiveHeaderInt(manualRes.headers.get("content-length"));
    if (directLen !== null) {
      return { status: manualRes.status, actualBytes: directLen, retryable: false };
    }
  } else if (manualRes.status < 300 || manualRes.status >= 400) {
    return {
      status: manualRes.status,
      actualBytes: null,
      retryable: isRetryableStatus(manualRes.status),
      retryAfterMs: parseRetryAfterMs(manualRes.headers.get("retry-after")),
    };
  }

  // Follow redirects for hosts that only supply Content-Length on the final target.
  const headRes = await fetchImpl(url, {
    method: "HEAD",
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!headRes.ok) {
    return {
      status: headRes.status,
      actualBytes: null,
      retryable: isRetryableStatus(headRes.status),
      retryAfterMs: parseRetryAfterMs(headRes.headers.get("retry-after")),
    };
  }
  const headLen =
    parsePositiveHeaderInt(headRes.headers.get("x-linked-size")) ??
    parsePositiveHeaderInt(headRes.headers.get("content-length"));
  if (headLen !== null) {
    return { status: headRes.status, actualBytes: headLen, retryable: false };
  }

  // Fallback for mirrors that omit Content-Length on HEAD: request 1 byte with Range.
  const rangeRes = await fetchImpl(url, {
    method: "GET",
    redirect: "follow",
    headers: { Range: "bytes=0-0" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  await rangeRes.body?.cancel().catch(() => undefined);
  if (!rangeRes.ok && rangeRes.status !== 206) {
    return {
      status: rangeRes.status,
      actualBytes: null,
      retryable: isRetryableStatus(rangeRes.status),
      retryAfterMs: parseRetryAfterMs(rangeRes.headers.get("retry-after")),
    };
  }
  const total =
    parseContentRangeTotal(rangeRes.headers.get("content-range")) ??
    parsePositiveHeaderInt(rangeRes.headers.get("content-length"));
  return { status: rangeRes.status, actualBytes: total, retryable: total === null };
}

async function probeRemoteSize(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  maxAttempts: number,
  retryBaseDelayMs: number,
): Promise<{
  status: number | null;
  actualBytes: number | null;
  remoteDigest?: string | null;
  lastError?: string;
}> {
  let lastStatus: number | null = null;
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let retryAfterMs: number | null = null;
    try {
      const res = await probeRemoteSizeOnce(url, fetchImpl, timeoutMs);
      lastStatus = res.status;
      retryAfterMs = res.retryAfterMs ?? null;
      if (res.actualBytes !== null || !res.retryable || attempt === maxAttempts) {
        return {
          status: res.status,
          actualBytes: res.actualBytes,
          remoteDigest: res.remoteDigest ?? null,
        };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt === maxAttempts) {
        return { status: lastStatus, actualBytes: null, lastError };
      }
    }
    const backoffMs = retryBaseDelayMs > 0 ? retryBaseDelayMs * 2 ** (attempt - 1) : 0;
    const waitMs = retryAfterMs !== null ? Math.max(retryAfterMs, backoffMs) : backoffMs;
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  return { status: lastStatus, actualBytes: null, lastError };
}

/**
 * Verifies every declared model and `mmproj` `sizeBytes` against the remote server's
 * actual file size (using Hugging Face `x-linked-size` / `Content-Length` with retries)
 * so download integrity checks (`modelBundle.ts` 98% minimum) never reject valid weights.
 */
export async function checkCatalogSizes(
  assets: readonly CatalogDownloadAsset[] = listCatalogDownloadAssets(),
  options: CheckCatalogSizesOptions = {},
): Promise<{ ok: boolean; results: CatalogSizeCheckResult[] }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxDiffRatio = options.maxDiffRatio ?? 0.005;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 300);

  const results = await Promise.all(
    assets.map(async (asset): Promise<CatalogSizeCheckResult> => {
      const { status, actualBytes, remoteDigest, lastError } = await probeRemoteSize(
        asset.url,
        fetchImpl,
        timeoutMs,
        maxAttempts,
        retryBaseDelayMs,
      );
      const digest = remoteDigest ?? null;
      const digestOk =
        isCommitPinnedUrl(asset.url) && digest !== null && digest === asset.sha256.toLowerCase();
      if (actualBytes === null) {
        return {
          asset,
          ok: false,
          actualBytes: null,
          status,
          diffRatio: null,
          remoteDigest: digest,
          digestOk,
          error: lastError ?? `HTTP ${status ?? "unknown"} or missing Content-Length`,
        };
      }
      const diffRatio = Math.abs(actualBytes - asset.sizeBytes) / actualBytes;
      const ok = diffRatio <= maxDiffRatio;
      return {
        asset,
        ok,
        actualBytes,
        status,
        diffRatio,
        remoteDigest: digest,
        digestOk,
        ...(ok
          ? {}
          : {
              error: `Declared ${asset.sizeBytes.toLocaleString("en-US")} bytes vs actual ${actualBytes.toLocaleString("en-US")} bytes (${(diffRatio * 100).toFixed(2)}% drift; max ${(maxDiffRatio * 100).toFixed(2)}%)`,
            }),
      };
    }),
  );

  return { ok: results.every((r) => r.ok), results };
}

export interface PinnedFileCheckResult {
  label: string;
  url: string;
  pin: PinnedDigest;
  ok: boolean;
  remoteDigest: string | null;
  status: number | null;
  error?: string;
}

type ProbeOptions = Pick<
  CheckCatalogSizesOptions,
  "fetchImpl" | "timeoutMs" | "maxAttempts" | "retryBaseDelayMs"
>;

/** Checks commit-pinned single files (the OCR files) against the publisher's `X-Linked-ETag`. */
export async function checkPinnedFiles(
  files: readonly { label: string; url: string; pin: PinnedDigest }[],
  options: ProbeOptions = {},
): Promise<{ ok: boolean; results: PinnedFileCheckResult[] }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const results = await Promise.all(
    files.map(async (file): Promise<PinnedFileCheckResult> => {
      const { status, remoteDigest, lastError } = await probeRemoteSize(
        file.url,
        fetchImpl,
        options.timeoutMs ?? 20_000,
        Math.max(1, options.maxAttempts ?? 3),
        Math.max(0, options.retryBaseDelayMs ?? 300),
      );
      const expected = (file.pin.sha256 ?? file.pin.gitBlobSha1 ?? "").toLowerCase();
      const digest = remoteDigest ?? null;
      const pinnedUrl = isCommitPinnedUrl(file.url);
      const ok = pinnedUrl && digest !== null && digest === expected;
      let error: string | undefined;
      if (!pinnedUrl) error = "URL is not pinned to a commit";
      else if (digest === null)
        error = lastError ?? `HTTP ${status ?? "unknown"}: no X-Linked-ETag`;
      else if (!ok) error = `pinned ${describePin(file.pin)} but the publisher lists ${digest}`;
      return {
        label: file.label,
        url: file.url,
        pin: file.pin,
        ok,
        remoteDigest: digest,
        status,
        ...(error === undefined ? {} : { error }),
      };
    }),
  );
  return { ok: results.every((r) => r.ok), results };
}

interface HubTreeEntry {
  type?: string;
  path?: string;
  size?: number;
  oid?: string;
  lfs?: { oid?: string; size?: number } | null;
}

/** Reads `/api/models/<repo>/tree/<revision>?recursive=true`, following `Link: rel="next"`. */
export async function fetchHubTree(
  repo: string,
  revision: string,
  fetchImpl: typeof fetch = fetch,
  host = "https://huggingface.co",
): Promise<HubTreeEntry[]> {
  const entries: HubTreeEntry[] = [];
  let url: string | null =
    `${host}/api/models/${repo}/tree/${encodeURIComponent(revision)}?recursive=true`;
  for (let page = 0; url !== null && page < 50; page += 1) {
    const res: Response = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} reading the file tree of ${repo}@${revision}`);
    entries.push(...((await res.json()) as HubTreeEntry[]));
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "");
    url = next?.[1] ?? null;
  }
  return entries;
}

export interface HubPinCheckResult {
  repo: string;
  revision: string;
  ok: boolean;
  checkedFiles: number;
  problems: string[];
  networkError?: string;
}

function hubFileProblem(path: string, pinned: HubPinnedFile, entry: HubTreeEntry | undefined) {
  if (!entry) return `${path}: not in the publisher's tree at the pinned commit`;
  const size = entry.lfs?.size ?? entry.size;
  if (size !== pinned.size) return `${path}: size ${String(size)} != pinned ${pinned.size}`;
  if (pinned.sha256 !== undefined) {
    return entry.lfs?.oid === pinned.sha256
      ? null
      : `${path}: publisher SHA-256 ${String(entry.lfs?.oid)} != pinned ${pinned.sha256}`;
  }
  return !entry.lfs && entry.oid === pinned.gitBlobSha1
    ? null
    : `${path}: publisher git blob id ${String(entry.oid)} != pinned ${pinned.gitBlobSha1}`;
}

/** Checks every pinned transformers.js file against the publisher's tree for the pinned commit. */
export async function checkHubPins(
  pins: Readonly<Record<string, HubPinnedRepo>> = HUB_MODEL_PINS,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; results: HubPinCheckResult[] }> {
  const results = await Promise.all(
    Object.entries(pins).map(async ([repo, pin]): Promise<HubPinCheckResult> => {
      let tree: HubTreeEntry[];
      try {
        tree = await fetchHubTree(repo, pin.revision, fetchImpl);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          repo,
          revision: pin.revision,
          ok: false,
          checkedFiles: 0,
          problems: [message],
          networkError: message,
        };
      }
      const byPath = new Map(tree.filter((e) => e.type === "file").map((e) => [e.path, e]));
      const problems = Object.entries(pin.files)
        .map(([path, file]) => hubFileProblem(path, file, byPath.get(path)))
        .filter((problem): problem is string => problem !== null);
      return {
        repo,
        revision: pin.revision,
        ok: problems.length === 0,
        checkedFiles: Object.keys(pin.files).length,
        problems,
      };
    }),
  );
  return { ok: results.every((r) => r.ok), results };
}

/** Files a model load never asks for, left out of the pins. */
const UNPINNED_HUB_FILES = /^(?:\.gitattributes|README\.md|LICENSE)$/;

/** Renders `hubModelPins.ts` for these repositories at the current commit of their `main`. */
export async function renderHubPins(
  repos: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const lines: string[] = [];
  for (const repo of [...repos].sort((a, b) => a.localeCompare(b))) {
    const infoRes = await fetchImpl(`https://huggingface.co/api/models/${repo}`);
    if (!infoRes.ok) throw new Error(`HTTP ${infoRes.status} reading ${repo}`);
    const { sha } = (await infoRes.json()) as { sha?: string };
    if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error(`${repo}: no commit id`);
    const tree = (await fetchHubTree(repo, sha, fetchImpl))
      .filter((e) => e.type === "file" && e.path && !UNPINNED_HUB_FILES.test(e.path))
      .sort((a, b) => String(a.path).localeCompare(String(b.path)));
    lines.push(`  ${JSON.stringify(repo)}: {`, `    revision: ${JSON.stringify(sha)},`);
    lines.push("    files: {");
    for (const e of tree) {
      const digest = e.lfs?.oid
        ? `sha256: ${JSON.stringify(e.lfs.oid)}`
        : `gitBlobSha1: ${JSON.stringify(e.oid)}`;
      const size = String(e.lfs?.size ?? e.size);
      lines.push(`      ${JSON.stringify(e.path)}: {`, `        size: ${size},`);
      lines.push(`        ${digest},`, "      },");
    }
    lines.push("    },", "  },");
  }
  return [
    "/**",
    " * Generated by `node scripts/check-model-sizes.ts --print-hub-pins <repo>...` from each",
    " * publisher's file tree on Hugging Face (`/api/models/<repo>/tree/<revision>?recursive=true`),",
    " * and checked again by `npm run check:model-sizes`. Do not edit by hand.",
    " *",
    " * For each transformers.js model: the commit its files are downloaded from and, for each",
    " * file, its size and the digest Hugging Face lists for it: `sha256` (the LFS object id) for",
    " * files kept in Git LFS, `gitBlobSha1` (the git blob id, a SHA-1) for small files kept in",
    " * plain git, for which no SHA-256 is published. `.gitattributes`, `README.md` and `LICENSE`",
    " * are left out: a model load never asks for them.",
    " */",
    'import type { PinnedDigest } from "./pinnedDigest.ts";',
    "",
    "export type HubPinnedFile = PinnedDigest & { readonly size: number };",
    "",
    "export interface HubPinnedRepo {",
    "  readonly revision: string;",
    "  readonly files: Readonly<Record<string, HubPinnedFile>>;",
    "}",
    "",
    "export const HUB_MODEL_PINS: Readonly<Record<string, HubPinnedRepo>> = {",
    ...lines,
    "};",
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const printAt = process.argv.indexOf("--print-hub-pins");
  if (printAt !== -1) {
    const repos = process.argv.slice(printAt + 1).filter((a) => !a.startsWith("-"));
    const chosen = repos.length > 0 ? repos : Object.keys(HUB_MODEL_PINS);
    process.stdout.write(await renderHubPins(chosen));
    return;
  }
  const allowOffline =
    process.argv.includes("--allow-offline") ||
    process.env["ASTRA_NAVI_ALLOW_OFFLINE_MODEL_CHECK"] === "1";
  const assets = listCatalogDownloadAssets();
  console.log(`Checking ${assets.length} catalog model files: sizes and pinned SHA-256…`);
  const catalog = await checkCatalogSizes(assets);
  for (const r of catalog.results) {
    const name = r.asset.fileName.padEnd(38);
    if (r.ok && r.digestOk) {
      console.log(`  OK   ${name} size=${r.actualBytes} sha256=${r.remoteDigest}`);
    } else if (!r.ok) {
      console.error(`  FAIL ${name} ${r.error ?? "unknown error"}`);
    } else {
      const unpinned = isCommitPinnedUrl(r.asset.url) ? "" : " (URL not pinned to a commit)";
      const listed = r.remoteDigest ?? "none";
      console.error(
        `  FAIL ${name} pinned ${r.asset.sha256}, publisher lists ${listed}${unpinned}`,
      );
    }
  }

  // Default addresses only: an `ASTRA_NAVI_OCR_*_URL` override is the user's own file.
  const ocr = ocrDownloads({}).map((f) => ({
    label: `OCR ${f.name}`,
    url: f.url,
    pin: f.pin as PinnedDigest,
  }));
  console.log(`\nChecking ${ocr.length} OCR files against their pinned digests…`);
  const ocrCheck = await checkPinnedFiles(ocr);
  for (const r of ocrCheck.results) {
    if (r.ok) console.log(`  OK   ${r.label.padEnd(38)} ${describePin(r.pin)}`);
    else console.error(`  FAIL ${r.label.padEnd(38)} ${r.error ?? "unknown error"}`);
  }

  const hubCount = Object.keys(HUB_MODEL_PINS).length;
  console.log(`\nChecking ${hubCount} transformers.js models against their pinned commits…`);
  const hub = await checkHubPins();
  for (const r of hub.results) {
    if (r.ok) console.log(`  OK   ${r.repo.padEnd(38)} ${r.checkedFiles} files @ ${r.revision}`);
    else console.error(`  FAIL ${r.repo.padEnd(38)} ${r.problems.slice(0, 5).join("; ")}`);
  }

  const failedCatalog = catalog.results.filter((r) => !r.ok || !r.digestOk);
  const failedOcr = ocrCheck.results.filter((r) => !r.ok);
  const failedHub = hub.results.filter((r) => !r.ok);
  const failures = failedCatalog.length + failedOcr.length + failedHub.length;
  if (failures > 0) {
    const allNetworkErrors =
      failedCatalog.every((r) => r.status === null && r.actualBytes === null) &&
      failedOcr.every((r) => r.status === null) &&
      failedHub.every((r) => r.networkError !== undefined);
    if (allowOffline && allNetworkErrors) {
      console.log(
        "\nSKIP: Offline or unreachable Hugging Face — skipping the remote model size and digest check.",
      );
      return;
    }
    console.error(`\nModel download check failed: ${failures} problem(s).`);
    process.exit(1);
  }
  console.log(
    `\nAll ${catalog.results.length} catalog files, ${ocrCheck.results.length} OCR files and ${hub.results.length} transformers.js models match their publisher's metadata.`,
  );
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  await main();
}
