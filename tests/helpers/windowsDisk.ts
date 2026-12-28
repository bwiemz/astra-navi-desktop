/**
 * A disk that behaves as Windows' does where the undo of a change could tell the difference, for
 * a test on Linux or macOS. A test file mocks both modules with it, then switches it on:
 *
 *     vi.mock("node:fs/promises", async (importOriginal) =>
 *       (await import("./helpers/windowsDisk.ts")).windowsPromises(await importOriginal()));
 *     vi.mock("node:fs", async (importOriginal) =>
 *       (await import("./helpers/windowsDisk.ts")).windowsSync(await importOriginal()));
 *
 *     windowsDisk.on = true;
 *
 * What it does as Windows does it (through Node's own fs there):
 *  - a folder opened for writing is refused, and a handle to a folder takes no mode and no date
 *    (EPERM). Nor a flush, which is not refused here: `syncFolder` never asks for one there;
 *  - of a mode only "may be written" is kept: a file reads 0o666 or 0o444, a folder the same;
 *    everything belongs to user 0 and group 0;
 *  - a file id has 64 bits: as a number it loses its last ones, and two neighbours look the same;
 *  - a copy brings the dates of what it was copied from along, the last change to it among them;
 *  - nothing is renamed over a folder or over a read-only file (EPERM);
 *  - what another program has open (`held`) is neither renamed, replaced nor removed (EBUSY), and
 *    the folder it is in is not empty (ENOTEMPTY).
 *
 * This file imports only types from `node:fs`: it is loaded by the very mocks that replace it.
 */
import type * as fs from "node:fs";
import type * as fsPromises from "node:fs/promises";

export const windowsDisk = {
  on: false,
  /** Places another program has open, and how many more times each is refused. */
  held: new Map<string, number>(),
  /** What was refused, for a test that wants to know that it was tried. */
  refused: [] as string[],
};

/** For an `afterEach`. */
export function windowsDiskOff(): void {
  windowsDisk.on = false;
  windowsDisk.held.clear();
  windowsDisk.refused.length = 0;
  broughtAlong.clear();
}

/** By file id: the last change that a copied file shows, until it is changed once more. */
const broughtAlong = new Map<bigint, { real: bigint; shown: bigint }>();

/** A sequence number in the upper bits, as NTFS gives one to each use of a file record. */
const HIGH = 0x00a5n << 48n;
const WRITES = 0o3;

function refusal(code: string, call: string, path: unknown): NodeJS.ErrnoException {
  windowsDisk.refused.push(`${call} ${String(path)}`);
  return Object.assign(new Error(`${code}: refused as on Windows, ${call} '${String(path)}'`), {
    code,
    syscall: call,
  });
}

interface AnyStats {
  mode: number | bigint;
  uid: number | bigint;
  gid: number | bigint;
  ino: number | bigint;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

function seen<T extends AnyStats | undefined>(info: T): T {
  if (!windowsDisk.on || info === undefined) return info;
  const big = typeof info.mode === "bigint";
  const mode = Number(info.mode);
  const kept = (mode & 0o170000) | (mode & 0o200 ? 0o666 : 0o444);
  const ino = BigInt(info.ino) | HIGH;
  const as = (value: number): number | bigint => (big ? BigInt(value) : value);
  const { ctimeNs } = info as { ctimeNs?: bigint };
  const brought = ctimeNs === undefined ? undefined : broughtAlong.get(BigInt(info.ino));
  return Object.assign(Object.create(Object.getPrototypeOf(info) as object) as T & object, info, {
    ...(brought !== undefined && brought.real === ctimeNs ? { ctimeNs: brought.shown } : {}),
    mode: as(kept),
    uid: as(0),
    gid: as(0),
    ino: big ? ino : Number(ino),
  });
}

function heldOpen(path: unknown): boolean {
  const left = windowsDisk.held.get(String(path)) ?? 0;
  if (left <= 0) return false;
  windowsDisk.held.set(String(path), left - 1);
  return true;
}

const holdsOpen = (folder: unknown): boolean =>
  [...windowsDisk.held].some(
    ([path, left]) => left > 0 && path.startsWith(`${String(folder)}/`) && heldOpen(path),
  );

interface Look {
  (path: string): AnyStats | undefined;
}

function refuseRename(from: unknown, to: unknown, look: Look): void {
  if (!windowsDisk.on) return;
  if (heldOpen(from) || heldOpen(to)) throw refusal("EBUSY", "rename", to);
  const at = look(String(to));
  if (at === undefined || String(from) === String(to)) return;
  if (at.isDirectory() || (Number(at.mode) & 0o200) === 0) throw refusal("EPERM", "rename", to);
}

type Sync = typeof fs;
type Promises = typeof fsPromises;
type AnyCall = (...args: never[]) => unknown;

/** `node:fs` as Windows' is, once it is switched on. */
export function windowsSync(actual: Sync): Sync {
  const real = (actual as Sync & { default: Sync }).default ?? actual;
  const look: Look = (path) => real.lstatSync(path, { throwIfNoEntry: false });
  const wrapped = {
    lstatSync: ((...args: Parameters<Sync["lstatSync"]>) =>
      seen(real.lstatSync(...args))) as AnyCall,
    statSync: ((...args: Parameters<Sync["statSync"]>) => seen(real.statSync(...args))) as AnyCall,
    fstatSync: ((...args: Parameters<Sync["fstatSync"]>) =>
      seen(real.fstatSync(...args))) as AnyCall,
    lstat: ((...args: unknown[]) => {
      const done = args.pop() as (error: Error | null, info?: AnyStats) => void;
      (real.lstat as unknown as (...all: unknown[]) => void)(
        ...args,
        (error: Error | null, info?: AnyStats) => done(error, seen(info)),
      );
    }) as AnyCall,
    renameSync: ((from: string, to: string) => {
      refuseRename(from, to, look);
      real.renameSync(from, to);
    }) as AnyCall,
    unlinkSync: ((path: string) => {
      if (windowsDisk.on && heldOpen(path)) throw refusal("EBUSY", "unlink", path);
      real.unlinkSync(path);
    }) as AnyCall,
    rmdirSync: ((path: string) => {
      if (windowsDisk.on && holdsOpen(path)) throw refusal("ENOTEMPTY", "rmdir", path);
      real.rmdirSync(path);
    }) as AnyCall,
  };
  return { ...actual, ...wrapped, default: { ...real, ...wrapped } } as unknown as Sync;
}

/** `node:fs/promises` as Windows' is, once it is switched on. */
export function windowsPromises(actual: Promises): Promises {
  const real = (actual as Promises & { default: Promises }).default ?? actual;
  const lookAt = async (path: string): Promise<AnyStats | undefined> =>
    real.lstat(path).catch(() => undefined);
  const refuseHeld = (call: string, path: unknown): void => {
    if (windowsDisk.on && heldOpen(path)) throw refusal("EBUSY", call, path);
  };
  const wrapped = {
    lstat: (async (...args: Parameters<Promises["lstat"]>) =>
      seen(await real.lstat(...args))) as AnyCall,
    stat: (async (...args: Parameters<Promises["stat"]>) =>
      seen(await real.stat(...args))) as AnyCall,
    open: (async (path: string, flags?: string | number, mode?: number) => {
      const handle = await real.open(path, flags, mode);
      if (!windowsDisk.on) return handle;
      const info = await handle.stat();
      const folder = info.isDirectory();
      if (folder && typeof flags === "number" && (flags & WRITES) !== 0) {
        await handle.close();
        throw refusal("EPERM", "open", path);
      }
      const stat = handle.stat.bind(handle) as (...args: unknown[]) => Promise<AnyStats>;
      Object.assign(handle, { stat: async (...args: unknown[]) => seen(await stat(...args)) });
      if (folder) {
        for (const call of ["chmod", "utimes"] as const) {
          Object.assign(handle, {
            [call]: async () => Promise.reject(refusal("EPERM", call, path)),
          });
        }
      }
      return handle;
    }) as AnyCall,
    mkdir: ((path: string, options?: object) =>
      real.mkdir(
        path,
        windowsDisk.on && typeof options === "object" ? { ...options, mode: 0o777 } : options,
      )) as AnyCall,
    rename: (async (from: string, to: string) => {
      const at = await lookAt(to);
      refuseRename(from, to, () => at);
      await real.rename(from, to);
    }) as AnyCall,
    copyFile: (async (from: string, to: string, mode?: number) => {
      await real.copyFile(from, to, mode);
      if (!windowsDisk.on) return;
      const { atime, mtime } = await real.stat(from);
      await real.utimes(to, atime, mtime);
      const source = await real.lstat(from, { bigint: true });
      const copy = await real.lstat(to, { bigint: true });
      const earlier = broughtAlong.get(source.ino);
      const shown = earlier?.real === source.ctimeNs ? earlier.shown : source.ctimeNs;
      broughtAlong.set(copy.ino, { real: copy.ctimeNs, shown });
    }) as AnyCall,
    unlink: (async (path: string) => {
      refuseHeld("unlink", path);
      await real.unlink(path);
    }) as AnyCall,
    rm: (async (path: string, options?: object) => {
      refuseHeld("rm", path);
      await real.rm(path, options);
    }) as AnyCall,
    rmdir: (async (path: string) => {
      if (windowsDisk.on && holdsOpen(path)) throw refusal("ENOTEMPTY", "rmdir", path);
      await real.rmdir(path);
    }) as AnyCall,
  };
  return { ...actual, ...wrapped, default: { ...real, ...wrapped } } as unknown as Promises;
}
