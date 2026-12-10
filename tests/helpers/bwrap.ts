/**
 * One answer, shared by every unit and E2E test, to "can this machine run bubblewrap sandboxes?"
 *
 * Being on PATH is not enough. Ubuntu 24.04 ships `bwrap` but AppArmor refuses unprivileged
 * user namespaces, and many containers forbid them, so the probe asks bwrap to build the same
 * kind of sandbox the product builds (fresh user, PID and network namespaces, read-only system
 * dirs) and run `true` in it.
 *
 * Where that fails, a test that needs bwrap is skipped with the probe's reason, so whoever runs
 * it can see why. In CI on Linux it fails instead: the workflow installs bwrap and opens user
 * namespaces, so a sandbox that does not work there means coverage silently lost, not a
 * different machine.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { announceHostSkip, hiddenForTest, hiddenReason, hostToolRequired } from "./hostTools.ts";

export interface BwrapAvailability {
  readonly usable: boolean;
  /** Why not, or what was found. Always non-empty. */
  readonly reason: string;
}

/** The part of Vitest's test context these helpers need. */
export interface SkippableContext {
  readonly skip: (note?: string) => never;
}

const PROBE_TIMEOUT_MS = 10_000;
const SYSTEM_RO_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/etc/alternatives"];
// The app looks for bwrap only on this PATH (CLEAN_BWRAP_HOST_PATH in src/core/microSandbox.ts),
// so a bwrap anywhere else would not make the sandbox tests pass either.
const APP_BWRAP_PATH = "/usr/local/bin:/usr/bin:/bin";

/** True when a test that needs bwrap must fail rather than skip: CI on Linux. */
export function bwrapRequired(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return hostToolRequired(env, platform);
}

function runBwrapProbe(): Promise<BwrapAvailability> {
  if (hiddenForTest("bwrap")) {
    return Promise.resolve({ usable: false, reason: hiddenReason("bwrap") });
  }
  if (process.platform !== "linux") {
    return Promise.resolve({
      usable: false,
      reason: `bubblewrap (bwrap) is Linux-only; this platform is ${process.platform}`,
    });
  }
  const args = [
    "--unshare-all",
    "--unshare-net",
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    ...SYSTEM_RO_DIRS.filter((dir) => existsSync(dir)).flatMap((dir) => ["--ro-bind", dir, dir]),
    "--",
    "true",
  ];
  return new Promise((resolve) => {
    execFile(
      "bwrap",
      args,
      { timeout: PROBE_TIMEOUT_MS, env: { PATH: APP_BWRAP_PATH } },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve({ usable: true, reason: "bwrap created a user-namespace sandbox" });
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        const why =
          code === "ENOENT"
            ? `bwrap is not installed where the app looks for it (${APP_BWRAP_PATH})`
            : `bwrap is installed but cannot create a user-namespace sandbox: ${
                stderr.trim() || error.message
              }`;
        resolve({ usable: false, reason: why });
      },
    );
  });
}

let cached: Promise<BwrapAvailability> | null = null;

/** Probes once per test file (each file has its own module graph) and remembers the answer. */
export function probeTestBwrap(): Promise<BwrapAvailability> {
  cached ??= runBwrapProbe();
  return cached;
}

function ciFailure(reason: string): Error {
  return new Error(
    `This test needs a working bubblewrap sandbox, and CI must provide one (CI=true on Linux): ${reason}. ` +
      "Install bubblewrap and allow unprivileged user namespaces " +
      "(sysctl kernel.apparmor_restrict_unprivileged_userns=0 on Ubuntu 24.04).",
  );
}

function announceSkip(reason: string): string {
  return announceHostSkip("bwrap", `no working bubblewrap sandbox (${reason})`);
}

/**
 * For a test that cannot do anything useful without bwrap: returns when bwrap works, skips the
 * test with the reason when it does not, and throws in CI on Linux.
 */
export async function requireBwrap(ctx: SkippableContext): Promise<void> {
  const status = await probeTestBwrap();
  if (status.usable) return;
  if (bwrapRequired()) throw ciFailure(status.reason);
  ctx.skip(announceSkip(status.reason));
}

/**
 * For a test that runs fail-closed checks everywhere and its live bwrap part only where bwrap
 * works: returns the probe's answer, but throws in CI on Linux when bwrap does not work, so the
 * live part cannot quietly drop out there.
 */
export async function bwrapForOptionalPart(): Promise<BwrapAvailability> {
  const status = await probeTestBwrap();
  if (status.usable) return status;
  if (bwrapRequired()) throw ciFailure(status.reason);
  announceSkip(status.reason);
  return status;
}

/**
 * For a file whose suites need bwrap, gated with `describe.skipIf(!bwrapReady)`: true when bwrap
 * works; false (with the skip line printed once) when it does not; and in CI on Linux, where it
 * must work, it throws, so the whole file fails loudly instead of its sandbox suites vanishing.
 */
export async function bwrapReadyForSuite(): Promise<boolean> {
  return (await bwrapForOptionalPart()).usable;
}
