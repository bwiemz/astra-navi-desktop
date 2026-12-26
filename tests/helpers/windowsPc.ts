/**
 * A Windows PC stood in for whole modules of the app: `node:path` follows Windows' rules, and
 * `C:\` is a folder of this machine. Every file call is written down while `pc.on` is set, the
 * synchronous ones included, and one that would reach another machine (`\\host\share` in any
 * spelling, `H:`, the drive of the home share, or a way through a link to one) fails here as it
 * does there when nobody answers.
 *
 * For `vi.mock("node:fs", async (original) => (await import("./helpers/windowsPc.ts")).standIn(
 * "fs", await original()))` and the like, so this file imports nothing. `process.platform` has to
 * be "win32" before the app's modules load (`vi.hoisted`): some read it once.
 */

type AnyFunction = (...args: unknown[]) => unknown;
type Module = Record<string, unknown>;

export const pc = {
  on: false,
  /** The folder of this machine that is `C:\`. */
  disk: "",
  /** Links on `C:\` that lead to another machine, with `/`, in lower case. */
  linksAway: [] as string[],
  /** The calls that would have reached another machine. */
  reached: [] as string[],
  /** All calls. */
  calls: [] as string[],
};

/** These two read a link itself, not what it leads to. */
const READS_THE_LINK_ONLY = /^(?:lstat|readlink)(?:Sync)?$/;
const TWO_PATHS = /^(?:copyFile|cp|link|rename)(?:Sync)?$/;

const slashed = (path: string): string => path.replace(/\\/g, "/");

function reaches(name: string, path: string): boolean {
  const plain = slashed(path).toLowerCase();
  return (
    /^(?:\/\/|\/\?\?\/|h:)/.test(plain) ||
    pc.linksAway.some(
      (link) =>
        plain.startsWith(`${link}/`) || (plain === link && !READS_THE_LINK_ONLY.test(name)),
    )
  );
}

/** Where a path on `C:\` is on this machine; any other path as it is. */
const onThisMachine = (path: string): string =>
  pc.disk !== "" && /^c:(?:[\\/]|$)/i.test(path) ? `${pc.disk}${slashed(path).slice(2)}` : path;

/** The same way back, for what a call answers. */
function onThePc(answer: unknown): unknown {
  if (typeof answer !== "string" || pc.disk === "") return answer;
  const [plain, disk] = [slashed(answer), slashed(pc.disk)];
  if (plain !== disk && !plain.startsWith(`${disk}/`)) return answer;
  return `C:${plain.slice(disk.length).replace(/\//g, "\\") || "\\"}`;
}

function standInFor(module: string, name: string, real: AnyFunction): AnyFunction {
  const promised = module.endsWith("promises");
  const stand = function (this: unknown, ...args: unknown[]): unknown {
    const paths = args
      .slice(0, TWO_PATHS.test(name) ? 2 : 1)
      .filter((arg): arg is string => typeof arg === "string");
    const line = `${module}.${name}(${paths.join(", ")})`;
    if (pc.on) pc.calls.push(line);
    if (paths.some((path) => reaches(name.replace(/\.native$/, ""), path))) {
      if (pc.on) pc.reached.push(line);
      const lost = Object.assign(new Error(`ENOENT: no such file or directory, ${line}`), { code: "ENOENT" });
      if (promised) return Promise.reject(lost);
      if (name === "existsSync") return false;
      throw lost;
    }
    const there = args.map((arg, at) =>
      at < paths.length && typeof arg === "string" ? onThisMachine(arg) : arg,
    );
    const answer = Reflect.apply(real, this, there);
    return answer instanceof Promise ? answer.then(onThePc) : onThePc(answer);
  };
  for (const key of Reflect.ownKeys(real)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    const own = Object.getOwnPropertyDescriptor(real, key);
    if (!own) continue;
    // `realpathSync.native` and `realpath.native` as well.
    if (key === "native" && typeof own.value === "function") {
      own.value = standInFor(module, `${name}.native`, own.value as AnyFunction);
    }
    Object.defineProperty(stand, key, own);
  }
  return stand;
}

/** `node:fs` or `node:fs/promises` of that PC. */
export function standIn(module: string, real: Module): Module {
  const out: Module = {};
  for (const [key, value] of Object.entries(real)) {
    if (key === "default") continue;
    // Classes (`Stats`, `Dirent`) are left as they are.
    out[key] =
      typeof value === "function" && /^[a-z]/.test(key)
        ? standInFor(module, key, value as AnyFunction)
        : value;
  }
  if (typeof real["promises"] === "object" && real["promises"] !== null) {
    out["promises"] = standIn(`${module}.promises`, real["promises"] as Module);
  }
  out["default"] = out;
  return out;
}

/** `node:child_process`: a program that is started may look anywhere, so each counts. */
export function noPrograms(real: Module): Module {
  const out: Module = {};
  for (const [key, value] of Object.entries(real)) {
    if (key === "default") continue;
    out[key] =
      typeof value === "function" && /^[a-z]/.test(key)
        ? (...args: unknown[]): never => {
            const line = `child_process.${key}(${args.flat().filter((arg) => typeof arg === "string").join(" ")})`;
            pc.reached.push(line);
            throw new Error(`${line} was not to run`);
          }
        : value;
  }
  out["default"] = out;
  return out;
}

/** `node:path` as Windows has it. */
export function windowsPaths(real: Module): Module {
  const win32 = real["win32"] as Module;
  return { ...win32, win32, posix: real["posix"], default: win32 };
}

/** What `run` reached on another machine. */
export async function reachedWhile(run: () => unknown): Promise<string[]> {
  pc.reached.length = 0;
  pc.calls.length = 0;
  pc.on = true;
  try {
    await run();
  } finally {
    pc.on = false;
  }
  return [...new Set(pc.reached)];
}
