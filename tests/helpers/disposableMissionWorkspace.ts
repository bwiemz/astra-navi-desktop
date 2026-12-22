import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { REAL_HOME_ROOTS_ENV } from "./realHomeGuard.ts";

function foldPath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

function isWithinFolder(candidate: string, folder: string): boolean {
  const c = foldPath(candidate);
  const f = foldPath(folder);
  return c === f || c.startsWith(f.endsWith(sep) ? f : `${f}${sep}`);
}

function getRealHomeRoots(): string[] {
  const raw = process.env[REAL_HOME_ROOTS_ENV];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

/**
 * Returns a fresh disposable workspace root outside the real user home directory.
 *
 * On Windows CI (`windows-latest`), `os.tmpdir()` sits under `C:\Users\runneradmin\AppData\Local\Temp`
 * while the checkout sits on `D:\a\...`; when spawned `npm` climbs parent dirs looking for
 * workspace `package.json`, `realHomeGuard` rightly blocks probing `C:\Users\runneradmin\...`.
 * Routing only those runs under `<cwd>/node_modules/.cache/astra-mission-ws` keeps `realHomeGuard`
 * 100% intact with zero real-home touches while keeping Linux/macOS runs in `os.tmpdir()`.
 */
export function createDisposableWorkspaceRoot(prefix: string): string {
  const roots = getRealHomeRoots();
  const tempDir = tmpdir();
  const cwd = process.cwd();
  const tempInRealHome = roots.some((root) => isWithinFolder(tempDir, root));
  const cwdInRealHome = roots.some((root) => isWithinFolder(cwd, root));
  if (tempInRealHome && !cwdInRealHome) {
    const base = join(cwd, "node_modules", ".cache", "astra-mission-ws");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(join(base, prefix));
  }
  return mkdtempSync(join(tempDir, prefix));
}
