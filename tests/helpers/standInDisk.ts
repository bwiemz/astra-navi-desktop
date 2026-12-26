import type { Stats } from "node:fs";
import { posix, win32 } from "node:path";
import type { DiskHost } from "../../src/core/questionFacts/ownDisk.ts";

/** Another computer's disks, as far as a question looks at them: no Windows or macOS is needed. */

export interface StandInDisk {
  /** The low half of this number is the disk's own. */
  dev?: bigint;
  /** The number of its top folder. On NTFS, as here when left out, it is always the same. */
  top?: bigint;
  /** What `statfs` says of its file system. Windows says 0 of every one. */
  type?: number;
  /** What the system calls the disk behind a letter that only stands for it; null: no name. */
  named?: string | null;
}

interface Computer {
  platform: "win32" | "darwin" | "linux";
  /** By their top folder: `C:\\`, `\\\\nas\\home\\`, `/Volumes/STICK`, `C:\\mnt\\second`. */
  disks: Record<string, StandInDisk>;
  folders?: string[];
  /** With the number of names each has. */
  files?: Record<string, number>;
  links?: Record<string, string>;
  /** `C:\\Users\\RUNNER~1` for what is really `C:\\Users\\runneradmin`. */
  short?: Record<string, string>;
  env?: Record<string, string>;
  /** The drive a path without one is on. */
  drive?: string;
}

const NTFS_TOP = 0x5000000000005n;

export function standInDisk(computer: Computer): DiskHost {
  const path = computer.platform === "win32" ? win32 : posix;
  const key = (name: string): string => (computer.platform === "linux" ? name : name.toLowerCase());
  const start = computer.drive ?? (computer.platform === "win32" ? "C:\\" : "/");
  const byKey = <T>(of: Record<string, T> = {}): Map<string, [string, T]> =>
    new Map(Object.entries(of).map(([name, value]) => [key(name), [name, value]]));
  const disks = byKey(computer.disks);
  const files = byKey(computer.files);
  const links = byKey(computer.links);
  const short = byKey(computer.short);
  const folders = new Map<string, string>();
  const known = [
    ...(computer.folders ?? []),
    ...Object.keys(computer.disks),
    ...[...Object.keys(computer.files ?? {}), ...Object.keys(computer.links ?? {})].map(
      path.dirname,
    ),
  ];
  for (const folder of known) {
    for (let at = folder; !folders.has(key(at)); at = path.dirname(at)) folders.set(key(at), at);
  }

  const fail = (code: string): never => {
    throw Object.assign(new Error(code), { code });
  };
  /** Where a path really leads, and whether it is there. */
  const walk = (typed: string, last = true, naming = false): { at: string; there: boolean } => {
    const full = path.resolve(start, typed);
    const { root } = path.parse(full);
    const disk = disks.get(key(root))?.[1] ?? fail("ENOENT");
    const names = full
      .slice(root.length)
      .split(path.sep)
      .filter((name) => name !== "");
    if (typeof disk.named === "string") return walk(path.join(disk.named, ...names), last, naming);
    if (naming && disk.named === null) fail("UNKNOWN");
    let at = disks.get(key(root))?.[0] ?? root;
    for (const [index, name] of names.entries()) {
      const next = key(path.join(at, name));
      const rest = names.slice(index + 1);
      const link = links.get(next);
      if (link && (last || rest.length > 0)) {
        return walk(path.join(link[1], ...rest), last, naming);
      }
      const found = short.get(next)?.[1] ?? folders.get(next) ?? files.get(next)?.[0] ?? link?.[0];
      if (found === undefined) return { at: path.join(at, name, ...rest), there: false };
      at = found;
    }
    return { at, there: true };
  };
  const present = (typed: string, last = true): string => {
    const { at, there } = walk(typed, last);
    return there ? at : fail("ENOENT");
  };
  const diskUnder = (at: string): [string, StandInDisk] => {
    for (let up = at; ; up = path.dirname(up)) {
      const disk = disks.get(key(up));
      if (disk) return disk;
      if (path.dirname(up) === up) return fail("ENOENT");
    }
  };
  /** As a promise, so that a failure is one too. */
  const later = <T>(work: () => T): Promise<T> => Promise.resolve().then(work);

  return {
    platform: computer.platform,
    path,
    env: computer.env ?? {},
    canonical: (typed) =>
      later(() => walk(typed, true, true).at).catch(() => path.resolve(start, typed)),
    realpath: (typed) =>
      later(() => {
        const { at, there } = walk(typed, true, true);
        return there ? at : fail("ENOENT");
      }),
    lstat: (typed) =>
      later(() => {
        const at = key(present(typed, false));
        const file = files.get(at);
        const stats: Partial<Stats> = {
          nlink: file?.[1] ?? 1,
          isFile: () => file !== undefined,
          isDirectory: () => folders.has(at),
          isSymbolicLink: () => links.has(at),
        };
        return stats as Stats;
      }),
    stat: (typed) =>
      later(() => {
        const at = present(typed);
        const [top, disk] = diskUnder(at);
        return { dev: disk.dev ?? 1n, ino: key(top) === key(at) ? (disk.top ?? NTFS_TOP) : 77n };
      }),
    statfs: (typed) =>
      later(() => ({
        type: computer.platform === "win32" ? 0 : (diskUnder(present(typed))[1].type ?? 0),
      })),
  };
}
