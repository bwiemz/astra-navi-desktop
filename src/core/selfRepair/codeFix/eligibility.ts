/** Whether her own-code fixes may run here at all. */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { probeBwrapAvailable } from "../../microSandbox.ts";
import { isPackagedRoot } from "../signature.ts";
import { dirtyTracked, headBranch, headCommit } from "./git.ts";
import type { BaseStamp, CodeFixEnv } from "./types.ts";

/** Set to "1", code fixes are off for the whole run (R59); another session's long-run driver uses it. */
export const NO_CODE_FIXES_ENV = "ASTRA_NAVI_NO_CODE_FIXES";
export const REFUSE_TURNED_OFF = "Code fixes are turned off for this run.";
export const REFUSE_NOT_LINUX = "Code fixes only run on Linux for now.";
export const REFUSE_PACKAGED = "This is an installed build, so there is no source checkout to fix.";
export const REFUSE_NO_GIT = "My code is not in a git checkout here.";
export const REFUSE_DIRTY =
  "The checkout has changes that are not committed, so I will not build on it.";
export const REFUSE_NO_NODE = "I cannot find node on the PATH to test a fix with.";
export const REFUSE_NODE_MAJOR = "The node on the PATH is not the version the project's CI uses.";
export const REFUSE_BWRAP =
  "The sandbox tool (bwrap) is not available, so I cannot test a fix safely.";
export const REFUSE_NO_TYPESCRIPT =
  "TypeScript is not installed in the checkout, so I cannot check a fix.";

/** The node major every `node-version:` in the CI file agrees on, or null when none or they differ. */
export function ciNodeMajor(ciYml: string): number | null {
  const majors = new Set<number>();
  for (const m of ciYml.matchAll(/^[ \t-]*node-version:[ \t]*["']?v?(\d+)/gm)) {
    majors.add(Number(m[1]));
  }
  if (majors.size !== 1) return null;
  const [only] = [...majors];
  return only ?? null;
}

export type Eligibility = { ok: true; env: CodeFixEnv } | { ok: false; reason: string };

/**
 * HEAD as the daemon started, the commit and the branch (or none, detached), which is what her
 * running code is from (spec §5.8 step 2, T11-256). Null where code fixes cannot run (turned off,
 * not Linux, a packaged build, no checkout) or git cannot say.
 */
export async function readStartHead(opts: {
  ownCodeRoot: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): Promise<BaseStamp | null> {
  if ((opts.env ?? process.env)[NO_CODE_FIXES_ENV] === "1") return null;
  if ((opts.platform ?? process.platform) !== "linux") return null;
  if (isPackagedRoot(opts.ownCodeRoot)) return null;
  const checkoutRoot = dirname(opts.ownCodeRoot);
  if (!existsSync(join(checkoutRoot, ".git"))) return null;
  try {
    return { commit: await headCommit(checkoutRoot), branch: await headBranch(checkoutRoot) };
  } catch {
    return null;
  }
}

function findNode(pathEnv: string): string | null {
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, "node");
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // not here; keep walking
    }
  }
  return null;
}

function nodeMajor(binary: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(binary, ["--version"], { timeout: 10_000, encoding: "utf8" }, (error, stdout) => {
      if (error !== null) {
        resolve(null);
        return;
      }
      const m = /^v(\d+)\./.exec(stdout.trim());
      resolve(m === null ? null : Number(m[1]));
    });
  });
}

function readCiNodeMajor(checkoutRoot: string): number | null {
  try {
    return ciNodeMajor(readFileSync(join(checkoutRoot, ".github", "workflows", "ci.yml"), "utf8"));
  } catch {
    return null;
  }
}

export async function checkEligibility(opts: {
  ownCodeRoot: string;
  platform?: NodeJS.Platform;
  pathEnv?: string;
  probeBwrap?: () => Promise<boolean>;
  /** Left out, the daemon's own environment. */
  env?: NodeJS.ProcessEnv;
}): Promise<Eligibility> {
  const no = (reason: string): Eligibility => ({ ok: false, reason });
  if ((opts.env ?? process.env)[NO_CODE_FIXES_ENV] === "1") return no(REFUSE_TURNED_OFF);
  if ((opts.platform ?? process.platform) !== "linux") return no(REFUSE_NOT_LINUX);
  if (isPackagedRoot(opts.ownCodeRoot)) return no(REFUSE_PACKAGED);
  const checkoutRoot = dirname(opts.ownCodeRoot);
  if (!existsSync(join(checkoutRoot, ".git"))) return no(REFUSE_NO_GIT);
  try {
    if ((await dirtyTracked(checkoutRoot)).length > 0) return no(REFUSE_DIRTY);
  } catch {
    return no(REFUSE_NO_GIT);
  }

  const nodeBinary = findNode(opts.pathEnv ?? process.env["PATH"] ?? "");
  if (nodeBinary === null) return no(REFUSE_NO_NODE);
  const wanted = readCiNodeMajor(checkoutRoot);
  const have = await nodeMajor(nodeBinary);
  if (wanted === null || have === null || have !== wanted) return no(REFUSE_NODE_MAJOR);

  if (!(await (opts.probeBwrap ?? probeBwrapAvailable)())) return no(REFUSE_BWRAP);

  try {
    createRequire(join(checkoutRoot, "package.json")).resolve("typescript");
  } catch {
    return no(REFUSE_NO_TYPESCRIPT);
  }

  try {
    const base = { commit: await headCommit(checkoutRoot), branch: await headBranch(checkoutRoot) };
    return { ok: true, env: { checkoutRoot, base, nodeBinary } };
  } catch {
    return no(REFUSE_NO_GIT);
  }
}
