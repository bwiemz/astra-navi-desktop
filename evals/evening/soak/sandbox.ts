/**
 * The live soak's sandbox (phase 10 slice 2): the program runs under `bwrap` with the machine's
 * files visible but the owner's own data folders emptied, the models and the checkout read-only,
 * and no network but loopback. Only this run's `--out` (and what is made inside it) is writable.
 */
import { randomUUID } from "node:crypto";
import { readdir, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The folders to hide, existing ones only: with `--dev-bind / /`, a mount point that is missing
 * would be created on his real disk. His data folders (`astra-navi`, `ai-chan`) and every config
 * folder named `astra-navi*` or `ai-chan*`.
 */
export async function hiddenDirs(env: NodeJS.ProcessEnv, home: string): Promise<string[]> {
  const dataHome = env["XDG_DATA_HOME"] || join(home, ".local", "share");
  const configHome = env["XDG_CONFIG_HOME"] || join(home, ".config");
  const found: string[] = [];
  for (const name of ["astra-navi", "ai-chan"]) {
    const dir = join(dataHome, name);
    if (await exists(dir)) found.push(dir);
  }
  let entries: string[] = [];
  try {
    entries = await readdir(configHome);
  } catch {
    // no config folder: nothing to hide there
  }
  for (const name of entries) {
    if (/^(?:astra-navi|ai-chan)/.test(name)) found.push(join(configHome, name));
  }
  return found;
}

export interface SandboxOptions {
  models: string;
  hide: readonly string[];
  /** Mounted read-only (the checkout): the run can never write the code it runs from (R21). */
  readOnly: readonly string[];
  /** Mounted writable again after the read-only ones, for a folder that lies inside one. */
  writable?: readonly string[];
  command: readonly string[];
}

/**
 * The arguments for `nice`. The order matters: the tmpfs mounts first, then the read-only
 * binds (so a models folder inside a hidden one stays visible), the models, the writable
 * binds, and last the network and the command.
 */
export function sandboxArgs(opts: SandboxOptions): string[] {
  return [
    "-n",
    "19",
    "ionice",
    "-c3",
    "bwrap",
    "--dev-bind",
    "/",
    "/",
    ...opts.hide.flatMap((dir) => ["--tmpfs", dir]),
    ...opts.readOnly.flatMap((dir) => ["--ro-bind", dir, dir]),
    "--ro-bind",
    opts.models,
    opts.models,
    ...(opts.writable ?? []).flatMap((dir) => ["--bind", dir, dir]),
    "--unshare-net",
    "--die-with-parent",
    ...opts.command,
  ];
}

/** What the sandbox looks like from inside, for the preflight's two sandbox checks.
 *  A models folder inside a hidden one stays visible on purpose, so the way to it is no leak. */
export async function sandboxFacts(
  models: string,
  hidden: readonly string[],
): Promise<{ modelsWritable: boolean; hiddenVisible: string[] }> {
  const probe = join(models, `.soak-write-probe-${randomUUID()}`);
  let modelsWritable = false;
  try {
    await writeFile(probe, "x");
    modelsWritable = true;
    await rm(probe, { force: true });
  } catch {
    // read-only (EROFS) or missing: not writable
  }
  const hiddenVisible: string[] = [];
  for (const dir of hidden) {
    try {
      const rel = relative(dir, models);
      const toModels =
        rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep)[0] : null;
      const entries = (await readdir(dir)).filter((name) => name !== toModels);
      if (entries.length > 0) hiddenVisible.push(dir);
    } catch {
      // not there from inside: hidden enough
    }
  }
  return { modelsWritable, hiddenVisible };
}
