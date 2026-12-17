/**
 * The live soak's sandbox (phase 10 slice 2, R32): the program runs under `bwrap` with the
 * machine's files visible and read-only (`--ro-bind / /`), the owner's own data, config, cache
 * and runtime folders emptied and read-only, and no network but loopback. Only the run's root
 * (`/tmp/astra-evening-soak-*`, R31) and its `--out` are writable, besides `/dev`, which stays
 * the machine's own and writable for the graphics card (`/dev/nvidia*`). `/dev/shm` in it is the
 * run's own empty tmpfs, so nothing written there outlives the run or shows in his session
 * (R38; still RAM the root's size cap does not count, until the run ends). `/dev/mqueue` and
 * `/dev/hugepages` are left as they are: the machine's, writable.
 * Inside, HOME, the XDG folders, the CUDA cache and TMPDIR point into the root, so a write that
 * would have gone to his home fails (EROFS) and ends the run instead.
 */
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** The run's root: made by the outer with `mkdtemp(ROOT_PREFIX)`, literally under /tmp (R31). */
export const ROOT_PREFIX = "/tmp/astra-evening-soak-";

/** Written by the inner into the root once it has started (R35, N7). */
const INNER_STARTED = ".soak-inner-started";

/** The inner marks the root as used: from here on the outer keeps it after the run. */
export function markInnerStarted(root: string): void {
  writeFileSync(join(root, INNER_STARTED), `${process.pid}\n`);
}

/**
 * What the outer does with the root once the sandbox has closed: an inner that never marked it
 * (bwrap failed to set up, or node failed before its first step) ran nothing, so the root goes
 * and the exit is 2, "did not start", as for a preflight refusal. Otherwise it is kept.
 */
export function rootAfterRun(root: string, code: number): { remove: boolean; code: number } {
  const started = existsSync(join(root, INNER_STARTED));
  if (!started || code === 2) return { remove: true, code: 2 };
  return { remove: false, code };
}

/** True when `path` is `dir` or inside it, by the paths as given. */
export function within(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Her folders' names, as the app and its packaged build spell them (`Astra Navi Desktop`). */
const HERS = /^(?:astra[- ]navi|ai[- ]chan)/i;

/** The entries of `dir` named as hers, as full paths; none when it cannot be listed. */
async function hersIn(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => HERS.test(name)).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * The folders to hide, existing ones only: bwrap cannot make a missing mount point on the
 * read-only root. His data folders (the default ones and an owner-set `ASTRA_NAVI_DATA_DIR` /
 * `AI_CHAN_DATA_DIR`), her Documents folders (and an owner-set workspace), every config and cache
 * entry named as hers (`astra-navi*`, `ai-chan*`, `Astra Navi Desktop`, M5), and the session's
 * runtime folder: `XDG_RUNTIME_DIR`, or `/run/user/<uid>` when that is unset (T5).
 */
export async function hiddenDirs(
  env: NodeJS.ProcessEnv,
  home: string,
  uid: number | null = process.getuid?.() ?? null,
): Promise<string[]> {
  const dataHome = env["XDG_DATA_HOME"] || join(home, ".local", "share");
  const configHome = env["XDG_CONFIG_HOME"] || join(home, ".config");
  const cacheHome = env["XDG_CACHE_HOME"] || join(home, ".cache");
  const owned = [
    "ASTRA_NAVI_DATA_DIR",
    "AI_CHAN_DATA_DIR",
    "ASTRA_NAVI_WORKSPACE",
    "AI_CHAN_WORKSPACE",
    "ASTRA_NAVI_WORKSPACE_DIR",
    "AI_CHAN_WORKSPACE_DIR",
  ]
    .map((name) => env[name]?.trim() ?? "")
    .filter((dir) => dir !== "" && isAbsolute(dir));
  // The session's sockets (D-Bus, secret service, ssh-agent, display) live here (R25).
  const runtime = env["XDG_RUNTIME_DIR"] || (uid === null ? "" : `/run/user/${uid}`);
  const candidates = [
    join(dataHome, "astra-navi"),
    join(dataHome, "ai-chan"),
    ...owned,
    join(home, "Documents", "Astra-Navi"),
    join(home, "Documents", "AI-chan"),
    ...(isAbsolute(runtime) ? [runtime] : []),
  ];
  const found: string[] = [];
  for (const dir of candidates) {
    if (!found.includes(dir) && (await exists(dir))) found.push(dir);
  }
  for (const dir of [...(await hersIn(configHome)), ...(await hersIn(cacheHome))]) {
    if (!found.includes(dir)) found.push(dir);
  }
  return found;
}

/** The real path of `path`, or of its nearest existing parent with the rest joined on. */
export async function realOrNearest(path: string): Promise<string> {
  let head = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(head), ...rest);
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      rest.unshift(basename(head));
      head = parent;
    }
  }
}

/**
 * The first of `dirs` that `path` lies in, by the paths as given or by their real paths
 * (T5 (2)): a symlink cannot carry `--out` into a hidden or read-only folder. Null when none.
 */
export async function trappedIn(path: string, dirs: readonly string[]): Promise<string | null> {
  const real = await realOrNearest(path);
  for (const dir of dirs) {
    if (within(dir, path) || within(await realOrNearest(dir), real)) return dir;
  }
  return null;
}

/**
 * The run's own home inside its root, made before use (R32): HOME, the XDG folders and the CUDA
 * cache under `<root>/home`, TMPDIR at `<root>/tmp`, the runtime folder at `<root>/run`. The
 * daemon's own folders (`data`, `workspace`, `cache`) are the rig's, beside them.
 */
export async function rootHome(root: string): Promise<Record<string, string>> {
  const home = join(root, "home");
  const dirs: Record<string, string> = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    CUDA_CACHE_PATH: join(home, ".cache", "nv"),
    TMPDIR: join(root, "tmp"),
    XDG_RUNTIME_DIR: join(root, "run"),
  };
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true, mode: 0o700 });
  return dirs;
}

export interface SandboxOptions {
  models: string;
  hide: readonly string[];
  /** Mounted read-only (the checkout): the run can never write the code it runs from (R21). */
  readOnly: readonly string[];
  /** The run's root and its `--out`: the only folders it may write (R31, R32). */
  writable: readonly string[];
  command: readonly string[];
}

/**
 * The arguments for `nice`. Later mounts win, so the order matters: the whole machine
 * read-only, `/dev` (the card), then a private `/dev/shm` over the machine's (after the `/dev`
 * bind, or that bind would bring the machine's back), and a fresh `/proc`; the hidden folders
 * as empty tmpfs; the read-only binds and the models (so a models folder inside a hidden one
 * stays visible); the writable root and `--out` (so an `--out` inside the checkout is
 * writable); then the hidden folders remounted read-only (after the binds inside them, whose
 * mount points bwrap makes there); last the network and the command. No step falls back to a
 * weaker mount (R32).
 */
export function sandboxArgs(opts: SandboxOptions): string[] {
  return [
    // An increment, clamped at 19: from a shell at a negative nice, 19 would land lower (M3).
    "-n",
    "39",
    "ionice",
    "-c3",
    "bwrap",
    "--ro-bind",
    "/",
    "/",
    "--dev-bind",
    "/dev",
    "/dev",
    "--tmpfs",
    "/dev/shm",
    "--proc",
    "/proc",
    ...opts.hide.flatMap((dir) => ["--tmpfs", dir]),
    ...opts.readOnly.flatMap((dir) => ["--ro-bind", dir, dir]),
    "--ro-bind",
    opts.models,
    opts.models,
    ...opts.writable.flatMap((dir) => ["--bind", dir, dir]),
    ...opts.hide.flatMap((dir) => ["--remount-ro", dir]),
    "--unshare-net",
    "--die-with-parent",
    ...opts.command,
  ];
}

/** True when a probe file could be written in `dir` (and it is removed again). */
async function writable(dir: string): Promise<boolean> {
  const probe = join(dir, `.astra-soak-probe-${randomUUID()}`);
  try {
    await writeFile(probe, "x", { flag: "wx" });
  } catch {
    // read-only (EROFS) or missing: not writable
    return false;
  }
  await rm(probe, { force: true });
  return true;
}

/**
 * What the sandbox looks like from inside, for the preflight's sandbox checks. A models folder
 * inside a hidden one stays visible on purpose, so the way to it is no leak. `outside` are
 * folders that must be read-only in here (his home, /tmp outside the root): the ones a probe
 * file could be written in are listed in `outsideWritable` (R32).
 */
export async function sandboxFacts(
  models: string,
  hidden: readonly string[],
  outside: readonly string[] = [],
): Promise<{ modelsWritable: boolean; hiddenVisible: string[]; outsideWritable: string[] }> {
  const modelsWritable = await writable(models);
  const outsideWritable: string[] = [];
  for (const dir of outside) if (await writable(dir)) outsideWritable.push(dir);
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
  return { modelsWritable, hiddenVisible, outsideWritable };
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
  root: string,
): NodeJS.ProcessEnv {
  const kept = Object.entries(base).filter(
    ([name]) => !(DROPPED_ENV as readonly string[]).includes(name),
  );
  return {
    ...Object.fromEntries(kept),
    EVENING_SOAK_INNER: "1",
    EVENING_SOAK_MODELS: models,
    EVENING_SOAK_HIDDEN: JSON.stringify(hide),
    EVENING_SOAK_ROOT: root,
    UV_THREADPOOL_SIZE: "2",
  };
}

/**
 * What the inner takes from its environment, checked: the models path must be the outer's own
 * answer (`expectedModels`), the hidden list is the env's union what is found here, so a
 * hand-made `EVENING_SOAK_HIDDEN` cannot make the hidden check empty, and the root must be a
 * folder the outer made with `mkdtemp(ROOT_PREFIX)` (R31).
 */
export async function innerSetup(
  env: NodeJS.ProcessEnv,
  home: string,
  expectedModels: string,
): Promise<{ models: string; hidden: string[]; root: string; reasons: string[] }> {
  const reasons: string[] = [];
  const root = env["EVENING_SOAK_ROOT"] ?? "";
  let rootIsFolder = false;
  try {
    rootIsFolder = (await lstat(root)).isDirectory();
  } catch {
    // missing: refused below
  }
  if (
    !isAbsolute(root) ||
    dirname(root) !== dirname(ROOT_PREFIX) ||
    !basename(root).startsWith(basename(ROOT_PREFIX)) ||
    !rootIsFolder
  ) {
    reasons.push(
      `EVENING_SOAK_ROOT (${root || "unset"}) is not a folder ${ROOT_PREFIX}*: the soak must be started by its outer step.`,
    );
  }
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
  return { models: reasons.length > 0 ? expectedModels : given, hidden, root, reasons };
}
