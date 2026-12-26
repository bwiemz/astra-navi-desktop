import type { Stats } from "node:fs";
import { lstat, realpath, stat, statfs } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { canonical } from "../riskRules.ts";

/** Whether a place is on a disk of this PC, by signs that are certain; anything else is not known. */

/** What a look at the disk asks of the system. Tests stand in a Windows or a macOS one. */
export interface DiskHost {
  readonly platform: NodeJS.Platform;
  readonly path: Pick<
    typeof posix,
    "basename" | "dirname" | "isAbsolute" | "join" | "parse" | "relative"
  >;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The name of a place behind every link, whether it is there or not. */
  canonical(path: string): Promise<string>;
  /** The system's own name; fails for a place that has none. */
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<Stats>;
  stat(path: string): Promise<{ dev: bigint; ino: bigint }>;
  statfs(path: string): Promise<{ type: number }>;
}

/** This machine. By the platform as it is now, so that a test may stand in for another one. */
export const NODE_DISK_HOST: DiskHost = {
  get platform() {
    return process.platform;
  },
  get path() {
    return process.platform === "win32" ? win32 : posix;
  },
  get env() {
    return process.env;
  },
  canonical,
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  stat: (path) => stat(path, { bigint: true }),
  statfs: (path) => statfs(path),
};

export interface Disk {
  /** Certainly a disk of this PC. */
  own: boolean;
  /** The service whose program makes up this drive: whatever is put on it goes there. */
  service: string | null;
}

export const NOT_KNOWN: Disk = { own: false, service: null };

/** The disk of `path`; for a place that is not there yet, the one that it will be on. */
export async function diskOf(path: string, host: DiskHost): Promise<Disk> {
  const existing = await deepestExisting(path, host);
  if (existing === null) return NOT_KNOWN;
  const seen =
    host.platform === "win32"
      ? windowsDisk(existing, host)
      : host.platform === "linux"
        ? linuxDisk(existing, host)
        : host.platform === "darwin"
          ? macDisk(existing, host)
          : NOT_KNOWN;
  return await Promise.resolve(seen).catch(() => NOT_KNOWN);
}

async function deepestExisting(path: string, host: DiskHost): Promise<string | null> {
  try {
    await host.stat(path);
    return path;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const up = host.path.dirname(path);
    return (code === "ENOENT" || code === "ENOTDIR") && up !== path
      ? deepestExisting(up, host)
      : null;
  }
}

/** File systems that keep what is on them on this machine (their numbers in statfs(2)). */
const LINUX_DISKS = new Set([
  0xef53, // ext2, ext3, ext4
  0x9123683e, // btrfs
  0x58465342, // xfs
  0x01021994, // tmpfs
  0x2fc12fc1, // zfs
  0xf2f52010, // f2fs
  0xca451a4e, // bcachefs
  0x794c7630, // overlay
  0x7366746e, // ntfs3
  0x4d44, // vfat
  0x2011bab0, // exfat
  0xf15f, // ecryptfs
]);

async function linuxDisk(path: string, host: DiskHost): Promise<Disk> {
  const { type } = await host.statfs(path);
  return { own: LINUX_DISKS.has(type >>> 0), service: null };
}

/**
 * macOS numbers its file systems anew at every start, in the order they are loaded, so a number
 * says nothing by itself. The same one as the startup disk's is the same kind (APFS), which only
 * ever is on a disk; a share, a mounted service and a stick have another.
 */
async function macDisk(path: string, host: DiskHost): Promise<Disk> {
  const [there, startup] = await Promise.all([host.statfs(path), host.statfs("/")]);
  return { own: there.type === startup.type, service: null };
}

/** The top folder of every NTFS disk is record 5 of its file table, in its fifth use. */
const NTFS_TOP = 0x0005_0000_0000_0005n;
/** Google Drive gives the drive that it makes up this number, on every PC. */
const GOOGLE_DRIVE = 0x1983_1116n;

/**
 * A drive letter is no proof: the system names a mapped share by its server, but a drive that a
 * program makes up (Google Drive's `G:`) by its letter, as it does a disk. Only NTFS itself has
 * the number above for its top folder. A stick with FAT, exFAT or ReFS on it looks like such a
 * made-up drive from here, and stays not known.
 */
async function windowsDisk(path: string, host: DiskHost): Promise<Disk> {
  // Drives that the system's own list of disks leaves out have no name here, and fail.
  const top = /^[A-Za-z]:\\/.exec(await host.realpath(path))?.[0];
  if (top === undefined) return NOT_KNOWN;
  // Another disk may be mounted in a folder of this one.
  const [there, drive] = await Promise.all([host.stat(path), host.stat(top)]);
  const [number, onDrive] = [BigInt.asUintN(32, there.dev), BigInt.asUintN(32, drive.dev)];
  return number === GOOGLE_DRIVE
    ? { own: false, service: "Google Drive" }
    : { own: number === onDrive && drive.ino === NTFS_TOP, service: null };
}
