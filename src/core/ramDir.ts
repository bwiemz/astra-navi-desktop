import { createHash } from "node:crypto";
import { stat, statfs } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/** `f_type` of a tmpfs and a ramfs on Linux (see statfs(2)): file systems held in memory. */
const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;

export interface RamDirOptions {
  /** Defaults to `$XDG_RUNTIME_DIR`. */
  runtimeDir?: string | undefined;
  platform?: NodeJS.Platform;
  statfsImpl?: (path: string) => Promise<{ type: number }>;
}

/**
 * A private folder held in memory, for files that must never reach the disk (a picture of
 * the screen while it is read), or null when there is none. On Linux that is a folder under
 * `$XDG_RUNTIME_DIR`, the per-user tmpfs systemd sets up, used only when it is in memory,
 * owned by this user and closed to everyone else. Each data folder gets its own folder in
 * it, so two instances never clear each other's.
 */
export async function ramBackedDir(
  forDataDir: string,
  purpose: string,
  options: RamDirOptions = {},
): Promise<string | null> {
  if ((options.platform ?? process.platform) !== "linux") return null;
  const base = "runtimeDir" in options ? options.runtimeDir : process.env["XDG_RUNTIME_DIR"];
  if (!base || !isAbsolute(base)) return null;
  try {
    const info = await stat(base);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) return null;
    const { type } = await (options.statfsImpl ?? statfs)(base);
    if (type !== TMPFS_MAGIC && type !== RAMFS_MAGIC) return null;
  } catch {
    return null;
  }
  const tag = createHash("sha256").update(forDataDir).digest("hex").slice(0, 16);
  return join(base, "astra-navi", tag, purpose);
}
