/**
 * The live soak's sandbox (phase 10 slice 2): the program runs under `bwrap` with the machine's
 * files visible but the owner's own data folders emptied, the models and the checkout read-only,
 * and no network but loopback. Only this run's `--out` (and what is made inside it) is writable.
 */
import { randomUUID } from "node:crypto";
import { readdir, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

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
  // The session's sockets (D-Bus, secret service, ssh-agent, display) live here (R25).
  const runtime = env["XDG_RUNTIME_DIR"];
  if (runtime && isAbsolute(runtime) && (await exists(runtime))) found.push(runtime);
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

/**
 * How the outer spawns the sandbox: in its own session (`detached`), so a Ctrl-C in the terminal
 * reaches only the outer, which writes the stop file instead of bwrap dying of it (R27).
 */
export function sandboxSpawnOptions(env: NodeJS.ProcessEnv): {
  stdio: "inherit";
  env: NodeJS.ProcessEnv;
  detached: true;
} {
  return { stdio: "inherit", env, detached: true };
}

/** Variables that point at sockets the sandbox must not hand on (R25). */
const DROPPED_ENV = [
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "WAYLAND_DISPLAY",
  "DISPLAY",
] as const;

/** The environment of the sandboxed child: the caller's, without socket pointers, plus ours. */
export function soakChildEnv(
  base: NodeJS.ProcessEnv,
  models: string,
  hide: readonly string[],
): NodeJS.ProcessEnv {
  const kept = Object.entries(base).filter(
    ([name]) => !(DROPPED_ENV as readonly string[]).includes(name),
  );
  return {
    ...Object.fromEntries(kept),
    EVENING_SOAK_INNER: "1",
    EVENING_SOAK_MODELS: models,
    EVENING_SOAK_HIDDEN: JSON.stringify(hide),
    UV_THREADPOOL_SIZE: "2",
  };
}

/**
 * What the inner takes from its environment, checked: the models path must be the outer's own
 * answer (`expectedModels`), and the hidden list is the env's union what is found here, so a
 * hand-made `EVENING_SOAK_HIDDEN` cannot make the hidden check empty.
 */
export async function innerSetup(
  env: NodeJS.ProcessEnv,
  home: string,
  expectedModels: string,
): Promise<{ models: string; hidden: string[]; reasons: string[] }> {
  const reasons: string[] = [];
  const given = env["EVENING_SOAK_MODELS"] ?? "";
  if (given === "" || !isAbsolute(given)) {
    reasons.push(
      "EVENING_SOAK_MODELS is empty or not an absolute path: the soak must be started by its outer step.",
    );
  } else if (resolve(given) !== resolve(expectedModels)) {
    reasons.push(
      `EVENING_SOAK_MODELS (${given}) is not this machine's models folder (${expectedModels}).`,
    );
  }
  let listed: string[] = [];
  try {
    const parsed: unknown = JSON.parse(env["EVENING_SOAK_HIDDEN"] ?? "");
    if (
      !Array.isArray(parsed) ||
      !parsed.every((dir): dir is string => typeof dir === "string" && isAbsolute(dir))
    ) {
      throw new Error("not a list of absolute paths");
    }
    listed = parsed;
  } catch {
    reasons.push(
      "EVENING_SOAK_HIDDEN is not a list of absolute paths: the soak must be started by its outer step.",
    );
  }
  const hidden = [...new Set([...listed, ...(await hiddenDirs(env, home))])];
  return { models: reasons.length > 0 ? expectedModels : given, hidden, reasons };
}
