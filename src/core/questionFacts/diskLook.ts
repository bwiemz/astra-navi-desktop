import { lstat, opendir, statfs } from "node:fs/promises";
import { posix } from "node:path";
import { matchesPattern, type Deed, type Pick } from "./commandReading.ts";

/**
 * A short look at the disk as a question is put: how many files a wildcard stands for right
 * now, and whether they lie on a disk of this PC. Names only, never what is in a file. A
 * place that may not be looked at, is slow, or holds very much stays "not known".
 */

export type SeenPick =
  | { kind: "names"; names: string[]; anyFolder: boolean }
  | { kind: "file" }
  | { kind: "folder"; files: number | null }
  | { kind: "missing" }
  | { kind: "unknown" };

export interface DiskLook {
  picks: ReadonlyMap<Pick, SeenPick>;
  /** Every place is certainly on a disk of this PC. */
  onOwnDisks: boolean;
}

export interface LookLimits {
  ms?: number;
  entries?: number;
}

/** File systems that keep what is on them on this machine (their numbers in statfs(2)). */
const OWN_DISKS = new Set([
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

/** `mayLook` says of each place whether it may be looked at at all. */
export async function lookAtPicks(
  deeds: readonly Deed[],
  mayLook: (path: string) => boolean,
  limits: LookLimits = {},
): Promise<DiskLook> {
  const until = performance.now() + (limits.ms ?? 150);
  const budget = { left: limits.entries ?? 5000, until };
  const picks = new Map<Pick, SeenPick>();
  let onOwnDisks = true;
  const look = async (): Promise<void> => {
    for (const { picks: wanted, kind, folders } of deeds) {
      for (const pick of wanted) {
        if (budget.left <= 0 || performance.now() > budget.until || !mayLook(pick.path)) {
          picks.set(pick, { kind: "unknown" });
          onOwnDisks = false;
          continue;
        }
        const seen = await lookAt(pick, folders && kind !== "write" && kind !== "look", budget);
        picks.set(pick, seen);
        onOwnDisks &&= await isOnOwnDisk(
          seen.kind === "missing" ? posix.dirname(pick.path) : pick.path,
        );
      }
    }
  };
  // A sleeping disk or a lost network folder must not hold the question back.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, (limits.ms ?? 150) * 2, "late");
  });
  const outcome = await Promise.race([look().catch(() => "late" as const), late]);
  clearTimeout(timer);
  return outcome === "late"
    ? { picks: new Map(picks), onOwnDisks: false }
    : { picks, onOwnDisks: onOwnDisks && process.platform === "linux" };
}

interface Budget {
  left: number;
  until: number;
}

async function lookAt(pick: Pick, inside: boolean, budget: Budget): Promise<SeenPick> {
  if (pick.pattern === null) {
    const info = await lstat(pick.path).catch((error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" ? "missing" : "unknown",
    );
    if (typeof info === "string") return { kind: info === "missing" ? "missing" : "unknown" };
    if (!info.isDirectory()) return { kind: "file" };
    return { kind: "folder", files: inside ? await filesUnder(pick.path, budget) : null };
  }
  const names: string[] = [];
  let anyFolder = false;
  try {
    for await (const entry of await opendir(pick.path)) {
      budget.left -= 1;
      if (budget.left < 0 || performance.now() > budget.until) return { kind: "unknown" };
      if (!matchesPattern(entry.name, pick.pattern)) continue;
      // Without the option for it, `rm` leaves folders where they are.
      if (entry.isDirectory()) {
        if (!inside) continue;
        anyFolder = true;
      }
      names.push(entry.name);
    }
  } catch {
    return { kind: "unknown" };
  }
  return { kind: "names", names, anyFolder };
}

async function filesUnder(folder: string, budget: Budget): Promise<number | null> {
  let files = 0;
  const waiting = [folder];
  try {
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      for await (const entry of await opendir(next)) {
        budget.left -= 1;
        if (budget.left < 0 || performance.now() > budget.until) return null;
        if (entry.isDirectory()) waiting.push(posix.join(next, entry.name));
        else files += 1;
      }
    }
  } catch {
    return null;
  }
  return files;
}

async function isOnOwnDisk(path: string): Promise<boolean> {
  const info = await statfs(path).catch(() => null);
  return info !== null && OWN_DISKS.has(info.type >>> 0);
}
