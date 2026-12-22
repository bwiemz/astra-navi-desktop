import { basename, dirname, join, resolve } from "node:path";
import {
  parseRuntimeSemver,
  type SignedRuntimeArch,
  type SignedRuntimeArtifact,
  type SignedRuntimePlatform,
} from "../signedRuntimeManifest.ts";
import { userCacheDir } from "../transientDirs.ts";
import type { ReleaseChannel } from "./types.ts";

export function canonicalSortObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSortObject);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalSortObject(entry);
    }
    return out;
  }
  return value;
}

/**
 * Resolves the default external recovery state directory strictly OUTSIDE `dataDir`
 * (sibling OS app-state directory `<dirname(dataDir)>/astra-recovery`, falling back to
 * `<userCacheDir>/recovery` if `dataDir` sits at a filesystem root).
 */
export function resolveDefaultExternalRecoveryDir(options: {
  dataDir: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}): string {
  const absDataDir = resolve(options.dataDir);
  const parent = dirname(absDataDir);
  if (parent && parent !== absDataDir) {
    return join(parent, "astra-recovery");
  }
  return join(
    userCacheDir({
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.env ? { env: options.env } : {}),
    }),
    "recovery",
  );
}

export function normalizePlatform(p: NodeJS.Platform): SignedRuntimePlatform | null {
  if (p === "linux" || p === "win32" || p === "darwin") return p;
  return null;
}

export function normalizeArch(a: string): SignedRuntimeArch | null {
  if (a === "x64" || a === "arm64") return a;
  return null;
}

export function safeStagedFilename(artifact: SignedRuntimeArtifact, channel: ReleaseChannel): string {
  const urlPath = new URL(artifact.url).pathname;
  const rawBase = basename(urlPath).replace(/[^A-Za-z0-9._-]/g, "_");
  const clean = rawBase && rawBase !== "." && rawBase !== ".." ? rawBase : `${artifact.id}.bin`;
  return `${channel}-${artifact.version}-${clean}`;
}

export function isPrereleaseVersion(version: string): boolean {
  const parsed = parseRuntimeSemver(version);
  return parsed !== null && parsed.prerelease.length > 0;
}

export async function readBoundedManifestText(response: Response, maxBytes: number): Promise<string> {
  const contentLen = response.headers.get("content-length");
  if (contentLen !== null) {
    const parsed = Number(contentLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`MANIFEST_TOO_LARGE: Content-Length ${parsed} exceeds ${maxBytes} byte limit.`);
    }
  }
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value) {
          total += next.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`MANIFEST_TOO_LARGE: Stream exceeded ${maxBytes} byte limit.`);
          }
          chunks.push(decoder.decode(next.value, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`MANIFEST_TOO_LARGE: Payload exceeded ${maxBytes} byte limit.`);
  }
  return text;
}
