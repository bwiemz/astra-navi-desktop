/** Runs a command on her patched worktree inside bubblewrap: no network, the CI version of Node, read-only tools. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  readSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { buildWorkspaceSandboxArgs } from "../../isolatedWorkspace.ts";
import { runBwrapCommand } from "../../microSandbox.ts";
import { openNoFollowSync } from "../../noFollowOpen.ts";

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
 * The only folders of the worktree a sandbox run may write (R24): the checks' reports and the
 * folders XDG points at. Every other path under /work is read-only.
 */
export const SANDBOX_SCRATCH_DIRS: readonly string[] = [".codefix", ".local", ".config"];

/** The most a host read of a file a sandbox run wrote takes in (I4). */
export const SANDBOX_READ_MAX_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * The text of a file a sandbox run may have written (a report, the formatted text), or null when
 * it is not a plain file of at most `SANDBOX_READ_MAX_BYTES` (I4). The run could leave a FIFO,
 * whose open would block her main thread for ever, or a symlink to `/dev/zero`, whose read would
 * never end: it is opened without following a symlink and without blocking, must be a regular
 * file once open, and at most the cap plus one byte is read. Null is "no report", which every
 * caller already treats as a failed check.
 */
export function readSandboxFile(file: string, maxBytes = SANDBOX_READ_MAX_BYTES): string | null {
  let fd: number;
  try {
    // openNoFollowSync adds the system's no-follow flag: a symlink at the name fails the open.
    fd = openNoFollowSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
      const got = readSync(fd, chunk, 0, chunk.length, null);
      if (got === 0) break;
      chunks.push(chunk.subarray(0, got));
      total += got;
    }
    return total > maxBytes ? null : Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Makes `dir` a real folder. A symlink or file there is removed first, never followed. */
function makeRealDir(dir: string): void {
  let stat: Stats | null = null;
  try {
    stat = lstatSync(dir);
  } catch {
    // Not there yet.
  }
  if (stat !== null && !stat.isDirectory()) unlinkSync(dir);
  mkdirSync(dir, { recursive: true });
}

/**
 * The checkout's `node_modules`, the CI Node and the worktree's `.git` gitfile are mounted
 * read-only, and so is the rest of the worktree (R24): her test and the tools it loads can only
 * read it. The scratch folders are the one writable place. The host makes each a real folder
 * before every run; inside, it is a mountpoint under a read-only /work, so the run cannot swap it
 * for a symlink. Tools that want a cache write it there; the checks pass the flags for that.
 */
export function createSandboxRunner(
  env: { checkoutRoot: string; nodeBinary: string },
  run: typeof runBwrapCommand = runBwrapCommand,
): SandboxRunner {
  return (argv, opts) => {
    for (const dir of SANDBOX_SCRATCH_DIRS) makeRealDir(join(opts.worktree, dir));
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
          ...SANDBOX_SCRATCH_DIRS.map((dir) => ({
            hostPath: `${opts.worktree}/${dir}`,
            containerPath: `/work/${dir}`,
            readOnly: false,
          })),
        ],
      }),
      // After every mount under /work. It is not recursive, so the scratch binds stay writable.
      "--remount-ro",
      "/work",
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
