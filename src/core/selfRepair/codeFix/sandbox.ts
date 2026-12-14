/** Runs a command on her patched worktree inside bubblewrap: no network, the CI version of Node, read-only tools. */
import { buildWorkspaceSandboxArgs } from "../../isolatedWorkspace.ts";
import { runBwrapCommand } from "../../microSandbox.ts";

export type SandboxResult = {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
};

/** Runs `node ...argv` with the worktree as /work. */
export type SandboxRunner = (
  argv: readonly string[],
  opts: { worktree: string; wallMs: number; signal?: AbortSignal },
) => Promise<SandboxResult>;

/**
 * The checkout's `node_modules` and the CI Node are mounted read-only; the worktree is the only
 * writable place, except its `.git` gitfile, which is read-only (R21). Tools that want a cache
 * (vitest, tsc) write it under /work, which is the worktree and is thrown away with it; the checks
 * pass the flags that put it there.
 */
export function createSandboxRunner(
  env: { checkoutRoot: string; nodeBinary: string },
  run: typeof runBwrapCommand = runBwrapCommand,
): SandboxRunner {
  return (argv, opts) => {
    const args = [
      ...buildWorkspaceSandboxArgs({
        workDir: opts.worktree,
        mounts: [
          {
            hostPath: `${env.checkoutRoot}/node_modules`,
            containerPath: "/work/node_modules",
            readOnly: true,
          },
          { hostPath: env.nodeBinary, containerPath: "/mounts/node/bin/node", readOnly: true },
          // The gitfile names her worktree's gitdir; rewritten, it would point host git at a
          // gitdir (config, filters) the sandbox made. No check needs to write it.
          { hostPath: `${opts.worktree}/.git`, containerPath: "/work/.git", readOnly: true },
        ],
      }),
      "--setenv",
      "PATH",
      "/mounts/node/bin:/usr/bin:/bin",
      "--",
      "node",
      ...argv,
    ];
    return run(args, { scratchDir: opts.worktree, wallMs: opts.wallMs, signal: opts.signal });
  };
}
