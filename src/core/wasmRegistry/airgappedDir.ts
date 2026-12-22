import { constants as fsConstants } from "node:fs";
import { lstat, stat, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openNoFollow } from "../noFollowOpen.ts";
import { isNetworkPath } from "../pathIdentity.ts";
import { dataDir as defaultDataDir } from "../paths.ts";
import { isInsideDataDir } from "../transientDirs.ts";
import { DARWIN_SYSTEM_ROOT_SYMLINKS } from "./constants.ts";
import { hasControlChars } from "./schemas.ts";

/**
 * Offline local directory mirror (`airgappedDir`) containment and symlink-safe reading helpers.
 */

export class AirgappedDirRefusedError extends Error {
  readonly code = "AIRGAPPED_DIR_REFUSED" as const;

  constructor(message: string) {
    super(message);
    this.name = "AirgappedDirRefusedError";
  }
}

/**
 * Validates that an offline mirror directory `airgappedDir` is strictly OUTSIDE sealed `dataDir`,
 * is not a network/UNC path, and contains ZERO symlink ancestors (`isInsideDataDir` + symlink
 * ancestor walk).
 */
export async function assertSafeAirgappedDir(
  rawAirgappedDir: string,
  sealedDataDir?: string,
): Promise<string> {
  const trimmed = typeof rawAirgappedDir === "string" ? rawAirgappedDir.trim() : "";
  if (!trimmed || trimmed.includes("\0") || hasControlChars(trimmed)) {
    throw new AirgappedDirRefusedError("airgappedDir path is empty or contains invalid characters.");
  }
  if (isNetworkPath(trimmed) || /^(?:\\\\|\/\/)[^\\/\s]/.test(trimmed)) {
    throw new AirgappedDirRefusedError("Refused network/UNC path for offline airgappedDir.");
  }

  const resolvedDir = resolve(trimmed);
  const effectiveDataDir = resolve(sealedDataDir?.trim() || defaultDataDir());

  if (await isInsideDataDir(resolvedDir, effectiveDataDir)) {
    throw new AirgappedDirRefusedError(
      "Refused offline airgappedDir located inside Astra's sealed dataDir.",
    );
  }

  // Symlink ancestor walk from target up to filesystem root (prevents symlink escapes into dataDir).
  let cur = resolvedDir;
  for (;;) {
    const info = await lstat(cur).catch(() => null);
    if (info?.isSymbolicLink()) {
      const isDarwinSystemRoot =
        process.platform === "darwin" && DARWIN_SYSTEM_ROOT_SYMLINKS.has(cur);
      if (!isDarwinSystemRoot) {
        throw new AirgappedDirRefusedError(
          `Refused symlink target or symlink ancestor directory for airgappedDir ("${cur}").`,
        );
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const dirStat = await stat(resolvedDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    throw new AirgappedDirRefusedError(`airgappedDir does not exist or is not a directory: "${resolvedDir}".`);
  }

  return resolvedDir;
}

/**
 * Reads a file inside `airgappedDir` strictly without following symlinks on ANY intermediate
 * component or the leaf file (`lstat` walk + `openNoFollow` + regular-file & size check).
 */
export async function readRegularFileInsideAirgappedDir(
  safeRootDir: string,
  relativePath: string,
  maxBytes: number,
  sealedDataDir?: string,
): Promise<Buffer> {
  const cleanRel = relativePath.trim().replace(/^\/+/, "");
  if (
    !cleanRel ||
    cleanRel.includes("\0") ||
    cleanRel.includes("\\") ||
    hasControlChars(cleanRel) ||
    isAbsolute(cleanRel)
  ) {
    throw new AirgappedDirRefusedError(`Refused unsafe relative path "${relativePath}" inside airgappedDir.`);
  }
  const parts = cleanRel.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new AirgappedDirRefusedError(`Refused path traversal "${relativePath}" inside airgappedDir.`);
  }

  // Walk every segment below `safeRootDir` ensuring zero symlinks along the subpath.
  let current = safeRootDir;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    current = join(current, seg);
    const relCheck = relative(safeRootDir, current);
    if (relCheck.startsWith(`..${sep}`) || relCheck === ".." || isAbsolute(relCheck)) {
      throw new AirgappedDirRefusedError(`Resolved path "${relativePath}" escaped airgappedDir.`);
    }
    const segInfo = await lstat(current).catch(() => null);
    if (segInfo?.isSymbolicLink()) {
      throw new AirgappedDirRefusedError(
        `Refused symlink component "${relativePath}" inside offline airgappedDir.`,
      );
    }
    if (i < parts.length - 1 && segInfo && !segInfo.isDirectory()) {
      throw new AirgappedDirRefusedError(
        `Invalid non-directory ancestor in airgappedDir path "${relativePath}".`,
      );
    }
  }

  const effectiveDataDir = resolve(sealedDataDir?.trim() || defaultDataDir());
  if (await isInsideDataDir(current, effectiveDataDir)) {
    throw new AirgappedDirRefusedError(
      `Refused airgappedDir file resolving inside sealed dataDir ("${relativePath}").`,
    );
  }

  let fh: FileHandle | null = null;
  try {
    fh = await openNoFollow(current, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new AirgappedDirRefusedError(
        `Refused non-regular file "${relativePath}" in offline airgappedDir.`,
      );
    }
    if (st.size > maxBytes) {
      throw new AirgappedDirRefusedError(
        `Offline airgappedDir file "${relativePath}" (${st.size} bytes) exceeds ${maxBytes} byte cap.`,
      );
    }
    return await fh.readFile();
  } finally {
    await fh?.close().catch(() => undefined);
  }
}
