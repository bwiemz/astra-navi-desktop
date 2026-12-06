import { lstat, mkdir, readdir } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { InvariantViolationError } from "../../helpers/errors.ts";
import { drainRealHomeTouches } from "../../../helpers/testHome.ts";
import { createE2eSandbox, type E2eSandbox } from "../../helpers/sandbox.ts";

export interface SnapshotEntry {
  readonly kind: "file" | "dir" | "symlink" | "other";
  readonly size: number;
  readonly mtimeMs: number;
  readonly mode: number;
}

export interface DataDirSnapshot {
  readonly path: string;
  readonly existed: boolean;
  readonly entries: ReadonlyMap<string, SnapshotEntry>;
}

export interface IsolatedE2eEnv extends E2eSandbox {
  readonly xdgConfigHome: string;
  readonly xdgCacheHome: string;
  readonly realHome: string;
  readonly realAstraDataDir: string;
  readonly realLegacyDataDir: string;
  assertRealUserDataUntouched(): Promise<void>;
}

function detectRealHome(): string {
  try {
    const passwdHome = userInfo().homedir;
    if (passwdHome && passwdHome.trim().length > 0) {
      return passwdHome;
    }
  } catch {
    // Fallback to process environment / os.homedir()
  }
  return homedir();
}

const REAL_USER_HOME = detectRealHome();

const SKIP_SNAPSHOT_DIRS = new Set(["voice-env", ".venv", "venv", "__pycache__"]);
const DEFAULT_SNAPSHOT_MAX_DEPTH = 16;

async function walkSnapshotDir(
  rootDir: string,
  relPrefix: string,
  depth: number,
  maxDepth: number,
  out: Map<string, SnapshotEntry>,
): Promise<void> {
  const currentDir = relPrefix ? join(rootDir, relPrefix) : rootDir;
  let dirEntries;
  try {
    dirEntries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const dirent of dirEntries) {
    const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
    const absPath = join(rootDir, relPath);
    let info;
    try {
      info = await lstat(absPath);
    } catch {
      continue;
    }
    const kind: SnapshotEntry["kind"] = info.isFile()
      ? "file"
      : info.isDirectory()
        ? "dir"
        : info.isSymbolicLink()
          ? "symlink"
          : "other";
    out.set(relPath, {
      kind,
      size: info.size,
      mtimeMs: info.mtimeMs,
      mode: info.mode & 0o777,
    });
    if (kind === "dir" && depth < maxDepth && !SKIP_SNAPSHOT_DIRS.has(dirent.name)) {
      await walkSnapshotDir(rootDir, relPath, depth + 1, maxDepth, out);
    }
  }
}

export async function snapshotDataDir(
  dirPath: string,
  maxDepth = DEFAULT_SNAPSHOT_MAX_DEPTH,
): Promise<DataDirSnapshot> {
  try {
    await lstat(dirPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { path: dirPath, existed: false, entries: new Map() };
    }
    throw err;
  }

  const entries = new Map<string, SnapshotEntry>();
  await walkSnapshotDir(dirPath, "", 0, maxDepth, entries);
  return { path: dirPath, existed: true, entries };
}

export async function createIsolatedE2eEnv(name: string): Promise<IsolatedE2eEnv> {
  const realHome = REAL_USER_HOME;
  const realAstraDataDir = join(realHome, ".local", "share", "astra-navi");
  const realLegacyDataDir = join(realHome, ".local", "share", "ai-chan");

  const sandbox = await createE2eSandbox(name);
  const xdgConfigHome = join(sandbox.root, "xdg-config");
  const xdgCacheHome = join(sandbox.root, "xdg-cache");
  await Promise.all([
    mkdir(xdgConfigHome, { recursive: true, mode: 0o700 }),
    mkdir(xdgCacheHome, { recursive: true, mode: 0o700 }),
  ]);

  // The real data folders are not looked at to tell: that would be a test reading the
  // user's real data (it once listed every file in them). The file guard every test loads
  // refuses any call under the real home, here and in the daemon and CLIs it starts, and
  // writes each one down; none may have been made.
  const assertRealUserDataUntouched = (): Promise<void> => {
    const touches = drainRealHomeTouches();
    if (touches.length > 0) {
      const named = touches.map((touch) => `${touch.call}(${touch.path})`).join(", ");
      return Promise.reject(
        new InvariantViolationError(
          "real-user-data-untouched",
          `The real home folder was looked at during an isolated E2E test: ${named}.`,
        ),
      );
    }
    return Promise.resolve();
  };

  // Register first so LIFO disposal checks user data after daemons/CLIs stop.
  sandbox.onDispose(assertRealUserDataUntouched);

  const env = (extra?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv => {
    return sandbox.env({
      XDG_CONFIG_HOME: xdgConfigHome,
      XDG_CACHE_HOME: xdgCacheHome,
      ...extra,
    });
  };

  const scopedProcessEnv = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    const extraKeys: readonly [string, string][] = [
      ["XDG_CONFIG_HOME", xdgConfigHome],
      ["XDG_CACHE_HOME", xdgCacheHome],
    ];
    const saved = extraKeys.map(([key]) => ({
      key,
      existed: Object.hasOwn(process.env, key),
      value: process.env[key],
    }));
    for (const [key, value] of extraKeys) {
      process.env[key] = value;
    }
    try {
      return await sandbox.scopedProcessEnv(fn);
    } finally {
      for (const prev of saved) {
        if (!prev.existed || prev.value === undefined) {
          Reflect.deleteProperty(process.env, prev.key);
        } else {
          process.env[prev.key] = prev.value;
        }
      }
    }
  };

  return {
    ...sandbox,
    xdgConfigHome,
    xdgCacheHome,
    realHome,
    realAstraDataDir,
    realLegacyDataDir,
    env,
    scopedProcessEnv,
    assertRealUserDataUntouched,
  };
}
