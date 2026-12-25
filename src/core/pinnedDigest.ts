import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";

/**
 * The digest a file's publisher lists for it, pinned in the app, so a file the app downloads
 * by default is used only when its bytes are the ones that were pinned.
 *
 * Hugging Face publishes a SHA-256 for every file kept in Git LFS (the `lfs.oid` of its file
 * tree, also sent as the `X-Linked-ETag` header). Small files kept in plain git (model configs,
 * tokenizers, the OCR dictionary) have no published SHA-256, only their git blob id: a SHA-1
 * over `blob <size>\0` followed by the bytes. Those are checked against that id instead.
 */
export type PinnedDigest =
  | { readonly sha256: string; readonly gitBlobSha1?: undefined }
  | { readonly gitBlobSha1: string; readonly sha256?: undefined };

const HEX64 = /^[a-f0-9]{64}$/;
const HEX40 = /^[a-f0-9]{40}$/;

/** True when the digest is well formed: 64 lowercase hex for SHA-256, 40 for a git blob id. */
export function isWellFormedPin(digest: PinnedDigest | null | undefined): digest is PinnedDigest {
  if (!digest) return false;
  if (typeof digest.sha256 === "string") return HEX64.test(digest.sha256);
  if (typeof digest.gitBlobSha1 === "string") return HEX40.test(digest.gitBlobSha1);
  return false;
}

function expectedHex(digest: PinnedDigest): string {
  return (digest.sha256 ?? digest.gitBlobSha1 ?? "").trim().toLowerCase();
}

/** "SHA-256 <hex>" or "git blob SHA-1 <hex>", for messages. */
export function describePin(digest: PinnedDigest): string {
  return digest.sha256 !== undefined
    ? `SHA-256 ${digest.sha256}`
    : `git blob SHA-1 ${digest.gitBlobSha1}`;
}

function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The digest of `bytes` in the algorithm of `digest`. */
export function digestOfBytes(bytes: Uint8Array, digest: PinnedDigest): string {
  if (digest.sha256 !== undefined) return createHash("sha256").update(bytes).digest("hex");
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

/** Streams a file and returns its digest in the algorithm of `digest`. Rejects once `signal` aborts. */
export async function digestOfFile(
  path: string,
  digest: PinnedDigest,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash(digest.sha256 !== undefined ? "sha256" : "sha1");
  if (digest.sha256 === undefined) {
    const info = await stat(path);
    hash.update(`blob ${info.size}\0`);
  }
  return new Promise<string>((resolve, reject) => {
    const stream = createReadStream(path, { signal });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

export function bytesMatchPin(
  bytes: Uint8Array,
  digest: PinnedDigest,
): { ok: boolean; actual: string } {
  const actual = digestOfBytes(bytes, digest);
  return { ok: isWellFormedPin(digest) && sameHex(expectedHex(digest), actual), actual };
}

export async function fileMatchesPin(
  path: string,
  digest: PinnedDigest,
  signal?: AbortSignal,
): Promise<{ ok: boolean; actual: string }> {
  const actual = await digestOfFile(path, digest, signal);
  return { ok: isWellFormedPin(digest) && sameHex(expectedHex(digest), actual), actual };
}

/** A file whose bytes are not the ones pinned for it. The message says what to do. */
export class PinnedDigestMismatchError extends Error {
  readonly code = "PINNED_DIGEST_MISMATCH";
  readonly label: string;
  readonly expected: PinnedDigest;
  readonly actual: string;

  constructor(label: string, expected: PinnedDigest, actual: string, removed: boolean) {
    super(
      `${label} does not match the ${describePin(expected)} its publisher lists (got ${actual}). ` +
        (removed ? "The file was removed; download it again." : "It was not used."),
    );
    this.name = "PinnedDigestMismatchError";
    this.label = label;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Next to a checked file: what was checked, so a file left untouched is not hashed again. */
const VERIFIED_SUFFIX = ".verified";

interface VerifiedMarker {
  digest: string;
  size: number;
  mtimeMs: number;
}

export function verifiedMarkerPath(path: string): string {
  return `${path}${VERIFIED_SUFFIX}`;
}

/** Records that `path`, as it is now, matched `digest`. Call only right after checking it. */
export async function recordPinVerified(path: string, digest: PinnedDigest): Promise<void> {
  const info = await stat(path);
  const marker: VerifiedMarker = {
    digest: expectedHex(digest),
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
  await writeFile(verifiedMarkerPath(path), `${JSON.stringify(marker)}\n`, { mode: 0o600 });
}

async function markerStillHolds(path: string, digest: PinnedDigest): Promise<boolean> {
  try {
    const [raw, info] = await Promise.all([readFile(verifiedMarkerPath(path), "utf8"), stat(path)]);
    const marker = JSON.parse(raw) as Partial<VerifiedMarker>;
    return (
      marker.digest === expectedHex(digest) &&
      marker.size === info.size &&
      marker.mtimeMs === info.mtimeMs
    );
  } catch {
    return false;
  }
}

/**
 * Makes sure a file on disk is the pinned one before it is used: one the app downloaded
 * before digests were pinned, or one put in its place by other means. A file that matched
 * once and has not changed since (same size and modification time) is not hashed again.
 * A mismatch removes the file, so the next attempt downloads the pinned one, and throws.
 */
export async function ensureFileMatchesPin(
  path: string,
  digest: PinnedDigest,
  label: string,
): Promise<void> {
  if (!isWellFormedPin(digest)) {
    throw new Error(`${label} has no well-formed pinned digest; it was not used.`);
  }
  if (await markerStillHolds(path, digest)) return;
  const check = await fileMatchesPin(path, digest);
  if (check.ok) {
    await recordPinVerified(path, digest);
    return;
  }
  await rm(path, { force: true });
  await rm(verifiedMarkerPath(path), { force: true });
  throw new PinnedDigestMismatchError(label, digest, check.actual, true);
}
