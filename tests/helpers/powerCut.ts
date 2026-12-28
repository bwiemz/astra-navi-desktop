/**
 * A PC that goes off in the middle of something, for a test: from the `left`th change of the disk
 * on, every further one fails, so what the program still tries leaves no trace, as if it had been
 * killed there. A test file wraps both modules with it:
 *
 *     vi.mock("node:fs/promises", async (importOriginal) =>
 *       (await import("./helpers/powerCut.ts")).withPowerCut(await importOriginal()));
 *
 * This file imports nothing from `node:fs`: it is loaded by the very mocks that replace it.
 */
export const power = {
  /** How many more changes the disk takes. */
  left: Infinity,
  /** Whether one was refused. */
  off: false,
};

export function powerOn(left = Infinity): void {
  power.left = left;
  power.off = false;
}

const CHANGES = [
  "rename",
  "rm",
  "unlink",
  "rmdir",
  "mkdir",
  "symlink",
  "link",
  "writeFile",
  "copyFile",
  "chmod",
  "utimes",
  "lutimes",
  "chown",
  "lchown",
];
const WRITES = 0o3;

type Call = (...args: unknown[]) => unknown;

export function withPowerCut<T extends object>(module: T): T {
  const real = module as Record<string, unknown>;
  // `node:fs` has its calls with a callback as well, and those are left alone: what is wrapped
  // of it are the ones that return when they are done.
  const waits = "openSync" in real;
  const spend = (): void => {
    if (power.left > 0) {
      power.left -= 1;
      return;
    }
    power.off = true;
    throw Object.assign(new Error("EIO: the PC is off"), { code: "EIO" });
  };
  const wrapped: Record<string, unknown> = {};
  for (const name of CHANGES.map((change) => (waits ? `${change}Sync` : change))) {
    const call = real[name] as Call | undefined;
    if (!call) continue;
    wrapped[name] = waits
      ? (...args: unknown[]) => (spend(), call(...args))
      : async (...args: unknown[]) => (spend(), call(...args));
  }
  const open = real["open"] as Call | undefined;
  if (open && !waits) {
    wrapped["open"] = async (path: string, flags: unknown = "r", ...more: unknown[]) => {
      const writes = typeof flags === "number" ? (flags & WRITES) !== 0 : flags !== "r";
      if (writes) spend();
      return open(path, flags, ...more);
    };
  }
  return { ...module, ...wrapped, default: { ...module, ...wrapped } };
}
