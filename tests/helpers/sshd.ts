/**
 * One answer to "can the fleet tests start a real SSH server of their own on this machine?"
 *
 * The real-SSH fleet tests start `sshd` as the user running them, with their own config, host
 * key and authorized_keys, listening on 127.0.0.1 only. That needs the server binary, which
 * distributions put in different places (Arch: /usr/bin/sshd; Debian and Ubuntu: /usr/sbin/sshd,
 * which is not on every user's PATH), and the client tools the app itself runs by name from
 * PATH (`ssh`, `ssh-keygen`, `ssh-keyscan`).
 *
 * Where they are missing, the tests are skipped with the reason, so whoever runs them can see
 * why. In CI on Linux they fail instead: the workflow installs openssh-server, so a server that
 * cannot be found there means coverage silently lost, not a different machine.
 */
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { announceHostSkip, hiddenForTest, hiddenReason, hostToolRequired } from "./hostTools.ts";

export interface SshTools {
  readonly usable: boolean;
  /** Why not, or what was found. Always non-empty. */
  readonly reason: string;
  /** Absolute path of the server binary, when found. */
  readonly sshd: string | null;
}

export interface FindSshToolsDeps {
  readonly exists?: (path: string) => boolean;
  readonly pathEnv?: string;
  /** Whose rules PATH is split and paths joined by: this system's when left out. */
  readonly platform?: NodeJS.Platform;
}

type PathRules = typeof posix;

/** Where distributions install the server binary, whether or not those folders are on PATH. */
export const SSHD_SYSTEM_DIRS: readonly string[] = [
  "/usr/sbin",
  "/usr/bin",
  "/usr/local/sbin",
  "/usr/local/bin",
  "/sbin",
];

/** The client programs `Fleet` runs by bare name, so they must be on PATH. */
const CLIENT_PROGRAMS = ["ssh", "ssh-keygen", "ssh-keyscan"] as const;

function pathDirs(pathEnv: string, path: PathRules): string[] {
  return pathEnv.split(path.delimiter).filter((dir) => dir.length > 0 && path.isAbsolute(dir));
}

/** The first `dir/name` that exists, looking in `dirs` in order. */
function firstIn(
  dirs: readonly string[],
  name: string,
  exists: (path: string) => boolean,
  path: PathRules,
) {
  for (const dir of new Set(dirs)) {
    const candidate = path.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

/** Finds `sshd` on PATH or in the system folders, and the client tools on PATH. */
export function findSshTools(deps: FindSshToolsDeps = {}): SshTools {
  // Only the real probe (no injected `exists`) honours ASTRA_TEST_HIDE_TOOLS.
  if (deps.exists === undefined && hiddenForTest("sshd")) {
    return { usable: false, reason: hiddenReason("sshd"), sshd: null };
  }
  const exists = deps.exists ?? existsSync;
  const path = (deps.platform ?? process.platform) === "win32" ? win32 : posix;
  const onPath = pathDirs(deps.pathEnv ?? process.env["PATH"] ?? "", path);
  const sshd = firstIn([...onPath, ...SSHD_SYSTEM_DIRS], "sshd", exists, path);
  if (sshd === null) {
    return {
      usable: false,
      reason: `sshd is not installed (looked on PATH and in ${SSHD_SYSTEM_DIRS.join(", ")})`,
      sshd: null,
    };
  }
  const missing = CLIENT_PROGRAMS.filter((name) => firstIn(onPath, name, exists, path) === null);
  if (missing.length > 0) {
    return {
      usable: false,
      reason: `${missing.join(", ")} not found on PATH (the app runs them by name)`,
      sshd,
    };
  }
  return { usable: true, reason: `sshd found at ${sshd}`, sshd };
}

/** True when a test that needs a real SSH server must fail rather than skip: CI on Linux. */
export function sshdRequired(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return hostToolRequired(env, platform);
}

/**
 * Whether the real-SSH tests should run at all: yes where the tools are here, and yes in CI on
 * Linux even when they are not, so that `requireSshd` fails them there. Prints why when not.
 */
export function shouldRunRealSsh(tools: SshTools): boolean {
  if (tools.usable || sshdRequired()) return true;
  announceHostSkip("sshd", `no real SSH server for the fleet tests (${tools.reason})`);
  return false;
}

/** The server's path, or a clear failure (in CI on Linux, where the workflow must provide it). */
export function requireSshd(tools: SshTools): string {
  if (tools.usable && tools.sshd !== null) return tools.sshd;
  throw new Error(
    `These tests need a real SSH server, and CI must provide one (CI=true on Linux): ${tools.reason}. ` +
      "Install openssh-server (sudo apt-get install -y openssh-server).",
  );
}
