import { fileURLToPath } from "node:url";
import {
  canonicalNameSync,
  isSameOrInsideName,
  NODE_PATH_HOST,
  type PathHost,
} from "./pathIdentity.ts";
import { normalizeFileUriCandidate } from "./privacyDefaults.ts";

export function safePercentDecode(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|[\\/]|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

export function decodeFileUriInput(raw: string): string {
  const trimmed = raw.trim();
  const normalizedFileUri = normalizeFileUriCandidate(trimmed);
  let candidate = normalizedFileUri ?? trimmed;
  if (!FILE_URI_PREFIX_RE.test(candidate)) {
    if (!/^file%3a/i.test(candidate)) return raw;
    candidate = safePercentDecode(candidate);
    if (!FILE_URI_PREFIX_RE.test(candidate)) return raw;
  }
  let decodedPath: string;
  const afterScheme = candidate.slice(5);
  if (/^\/\/(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^\/\/(?:~|%7e)/i, "")}`;
  } else if (/^(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^(?:~|%7e)/i, "")}`;
  } else {
    try {
      // As the system it runs on reads it: on Windows `file://host/share` is `\\host\share`.
      decodedPath = fileURLToPath(candidate, { windows: process.platform === "win32" });
    } catch {
      try {
        const parsed = new URL(candidate);
        const host = safePercentDecode(parsed.hostname || "");
        if (host === "~") {
          const p = parsed.pathname === "/" && !/\/$/.test(candidate) ? "" : parsed.pathname;
          decodedPath = `~${p}`;
        } else {
          decodedPath =
            parsed.pathname || candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
        }
      } catch {
        decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
      }
    }
  }
  let decoded = safePercentDecode(decodedPath);
  const slashNorm = decoded.replace(/\\/g, "/");
  if (/^\/+~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
  } else if (/^~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm;
  } else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  return decoded;
}

export function canonicalSync(path: string, host: PathHost = NODE_PATH_HOST): string {
  return canonicalNameSync(decodeFileUriInput(path).replace(/\\/g, "/"), host);
}

/**
 * True only when `path` is certainly `folder` or inside it, whichever of their names each
 * was given under. A doubt counts as outside: this is the test that lets a thing through.
 */
export function isInside(path: string, folder: string, host: PathHost = NODE_PATH_HOST): boolean {
  return isSameOrInsideName(canonicalSync(path, host), canonicalSync(folder, host), host);
}

/** True when two paths are certainly the same place, whichever name each was given under. */
export function isSamePath(a: string, b: string, host: PathHost = NODE_PATH_HOST): boolean {
  const first = canonicalSync(a, host);
  const second = canonicalSync(b, host);
  return isSameOrInsideName(first, second, host) && isSameOrInsideName(second, first, host);
}
