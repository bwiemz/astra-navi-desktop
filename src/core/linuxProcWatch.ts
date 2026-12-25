import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { classifyProtectedGame } from "./antiCheatGuard.ts";
import type { OsProcessEvent, OsProcessEventSource } from "./gameWatch.ts";

/** Default interval of the Linux process look (zero memory reads; <= 250 ms lockout). */
export const DEFAULT_LINUX_PROC_SCAN_MS = 50;

/** `/proc` is listed this often, whatever the counter says. */
const LISTING_MS = 1_000;
/** Every program's name is read again within this time: any may become a game by exec. */
const NAME_AGAIN_MS = 210;
/** How fast looks that came late are forgotten again: what one look keeps of the wait before it. */
const WAIT_KEPT = 0.9;
/** A new process mostly takes its real name now, so for this long it is read at every look. */
const NEWBORN_MS = 1_000;
/** More new tasks than this in one look, and listing `/proc` is cheaper than asking for each. */
const MOST_NEW_TASKS = 256;
/** So many processes the counter never told of, and more than it did, and it is not believed. */
const MISSES_BEFORE_DISTRUST = 3;

const DIGIT_0 = 48;
const DIGIT_9 = 57;
const READ_BYTES = 4_096;

interface WatchedProcess {
  readonly pid: number;
  readonly commPath: string;
  name: string;
  protected: boolean;
  /** The look (by number) and the time at which its name was last read. */
  lastLook: number;
  readAt: number;
  /** Until this time it counts as newborn. */
  newbornUntil: number;
  /** The last listing of `/proc` it was in. */
  listing: number;
}

/**
 * Tells of protected anti-cheat processes on Linux within `<= 250 ms` (typically one look, 50 ms).
 *
 * Strictly Anti-Cheat Safe: reads ONLY process names and ids (`/proc/<pid>/comm`, and the
 * `Name`/`Tgid`/`PPid` lines of `/proc/<pid>/status`), NEVER `/proc/<pid>/mem`, `/maps`,
 * `/pagemap`, `/environ`, or `ptrace`.
 *
 * One look costs one small read: the last id the kernel gave out, from `/proc/loadavg`. Ids are
 * given out in order, to threads as well as processes, so what is new since the last look is
 * exactly the ids in between, and only those are read. A name can also change under an id that
 * stays (exec, or a program naming itself), and nothing tells of that, so names are read again:
 *  - at every look while a process is new, and for as long as it is a protected one,
 *  - when a process gains a thread or a child, which a game does as soon as it runs,
 *  - within 210 ms for all of them, a part of them at each look: the later the looks have been
 *    coming, on a main thread with other work, the larger that part.
 * Kernel threads can never become a program and are left out. `/proc` is listed every second for
 * whatever the counter did not tell of, and at every look where there is no counter to believe (a
 * container that answers `/proc/loadavg` itself).
 */
export class LinuxProcRapidWatcher implements OsProcessEventSource {
  private readonly procRoot: string;
  private readonly scanIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly buffer = Buffer.allocUnsafe(READ_BYTES);
  private timer: NodeJS.Timeout | null = null;
  private onEvent: ((event: OsProcessEvent) => void) | null = null;
  private loadavg: number | null = null;
  private counterBelieved = true;
  /** New processes the counter told of, and ones only a listing found. */
  private told = 0;
  private missed = 0;
  /** Found by the last listing with an id not given out yet, going by the counter. */
  private ahead: number[] = [];
  /** The last id given out as of the last look; null until one was read. */
  private newest: number | null = null;
  private look = 0;
  /** Time as the looks count it: a look stands for one interval, or for as long as it was late. */
  private clock = 0;
  private lookedAt = 0;
  /** How long the wait from one look to the next is to be reckoned with. */
  private usualWait = 0;
  private listedAt = 0;
  private listing = 0;
  /** The names that are to be read at this look, and what is left over of one. */
  private namesDue = 0;
  /** In the order their names were last read, the longest ago first. */
  private readonly processes = new Map<number, WatchedProcess>();
  /** Kernel threads, with the last listing each was in. */
  private readonly kernelThreads = new Map<number, number>();
  /** Ids given out but not there yet at the last look: a task shows up a moment after its id. */
  private pending: number[] = [];

  constructor(
    options: {
      procRoot?: string;
      scanIntervalMs?: number;
      nowMs?: () => number;
    } = {},
  ) {
    this.procRoot = options.procRoot ?? "/proc";
    this.scanIntervalMs = Math.max(
      10,
      Math.min(125, Math.round(options.scanIntervalMs ?? DEFAULT_LINUX_PROC_SCAN_MS)),
    );
    this.nowMs = options.nowMs ?? (() => performance.now());
  }

  start(onEvent: (event: OsProcessEvent) => void): void {
    this.onEvent = onEvent;
    if (this.timer) return;
    try {
      this.loadavg = openSync(`${this.procRoot}/loadavg`, "r");
    } catch {
      this.loadavg = null;
    }
    this.scanOnce();
    this.timer = setInterval(() => this.scanOnce(), this.scanIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.loadavg !== null) {
      closeSync(this.loadavg);
      this.loadavg = null;
    }
    this.processes.clear();
    this.kernelThreads.clear();
    this.pending = [];
    this.newest = null;
    this.counterBelieved = true;
    this.told = 0;
    this.missed = 0;
    this.ahead = [];
    this.look = 0;
    this.clock = 0;
    this.usualWait = 0;
    this.listing = 0;
    this.namesDue = 0;
    this.onEvent = null;
  }

  /** One look; emits spawn/exit deltas for protected processes. */
  scanOnce(): void {
    if (!this.onEvent) return;
    this.countLook();
    const before = this.newest;
    const newest = this.counterBelieved ? this.readNewestId() : null;
    this.newest = newest;

    if (newest === null || before === null) {
      this.list(null);
    } else if (newest < before || newest - before > MOST_NEW_TASKS) {
      // Ids started again from the bottom, or too many are new: any of them may be a new process.
      this.kernelThreads.clear();
      this.ahead = [];
      for (const known of this.processes.values()) known.newbornUntil = this.clock + NEWBORN_MS;
      this.list(null);
    } else {
      const retry = this.pending;
      this.pending = [];
      for (const pid of retry) if (this.readNewTask(pid, true)) this.told += 1;
      for (let pid = before + 1; pid <= newest; pid += 1) {
        if (this.readNewTask(pid, false)) this.told += 1;
      }
      // By now the counter must have come to what was there before it, or it does not tell of it.
      for (const pid of this.ahead) if (pid > newest) this.noteMissed();
      this.ahead = [];
      if (this.clock - this.listedAt >= LISTING_MS) this.list(newest);
    }
    this.readNames();
  }

  private countLook(): void {
    const at = this.nowMs();
    this.look += 1;
    if (this.look > 1) {
      const waited = Math.max(this.scanIntervalMs, at - this.lookedAt);
      this.clock += waited;
      this.usualWait = Math.max(waited, this.usualWait * WAIT_KEPT);
    }
    this.lookedAt = at;
  }

  /**
   * Reads the names due at this look: the new and the protected ones, and as many of the others,
   * the longest unread first, as leave none too old if the next look is as late as the last ones.
   */
  private readNames(): void {
    // A name read goes to the end of the map: from the first one read at this look on, all were.
    let others = 0;
    for (const known of this.processes.values()) {
      if (known.lastLook === this.look) break;
      if (known.protected || this.clock <= known.newbornUntil) this.readName(known);
      else others += 1;
    }
    const wait = Math.max(this.scanIntervalMs, this.usualWait);
    this.namesDue += others / Math.max(1, Math.floor(NAME_AGAIN_MS / wait));
    for (const known of this.processes.values()) {
      if (known.lastLook === this.look) break;
      if (this.namesDue < 1 && this.clock + wait - known.readAt <= NAME_AGAIN_MS) break;
      this.namesDue -= 1;
      this.readName(known);
    }
    this.namesDue = Math.min(1, Math.max(0, this.namesDue));
  }

  /** The last id the kernel gave out: the last number of `/proc/loadavg`; null when there is none. */
  private readNewestId(): number | null {
    if (this.loadavg === null) return null;
    let end: number;
    try {
      end = readSync(this.loadavg, this.buffer, 0, 128, 0);
    } catch {
      return null;
    }
    while (end > 0 && !isDigit(this.buffer[end - 1])) end -= 1;
    let start = end;
    while (start > 0 && isDigit(this.buffer[start - 1])) start -= 1;
    let id = 0;
    for (let i = start; i < end; i += 1) id = id * 10 + (this.buffer[i] ?? DIGIT_0) - DIGIT_0;
    return id > 0 ? id : null;
  }

  /**
   * Goes through `/proc`: tells of processes gone, and reads the ones not known yet. `newest` is
   * the last id the counter gave for this look, or null when it is not to be judged: a process up
   * to it that is still unknown is one it missed.
   */
  private list(newest: number | null): void {
    let entries: string[];
    try {
      entries = readdirSync(this.procRoot);
    } catch {
      return;
    }
    this.listing += 1;
    this.listedAt = this.clock;
    for (const entry of entries) {
      const first = entry.charCodeAt(0);
      if (first < DIGIT_0 || first > DIGIT_9) continue;
      const pid = Number(entry);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      if (this.kernelThreads.has(pid)) {
        this.kernelThreads.set(pid, this.listing);
        continue;
      }
      const known = this.processes.get(pid);
      if (known) {
        known.listing = this.listing;
        continue;
      }
      const found = this.readNewTask(pid, true);
      if (!found || newest === null || this.pending.includes(pid)) continue;
      if (pid <= newest) this.noteMissed();
      else this.ahead.push(pid);
    }
    for (const known of this.processes.values()) {
      if (known.listing !== this.listing) this.forget(known);
    }
    for (const [pid, listing] of this.kernelThreads) {
      if (listing !== this.listing) this.kernelThreads.delete(pid);
    }
  }

  /** The counter did not tell of a process: after enough of them it is no longer asked. */
  private noteMissed(): void {
    this.missed += 1;
    if (this.missed >= MISSES_BEFORE_DISTRUST && this.missed > this.told)
      this.counterBelieved = false;
  }

  /** Reads a task not known yet. True when it is a process that is now watched. */
  private readNewTask(pid: number, lastTry: boolean): boolean {
    this.kernelThreads.delete(pid);
    const known = this.processes.get(pid);
    if (known) {
      // Seen by a listing before the counter told of it, or its number was given out again.
      known.newbornUntil = this.clock + NEWBORN_MS;
      this.readName(known);
      return false;
    }

    const commPath = `${this.procRoot}/${pid}/comm`;
    const status = this.read(`${this.procRoot}/${pid}/status`);
    let name: string;
    if (status === null) {
      const comm = this.read(commPath);
      if (comm === null) {
        if (!lastTry) this.pending.push(pid);
        return false;
      }
      name = comm.trim();
    } else {
      const leader = statusNumber(status, "Tgid");
      if (leader !== null && leader !== pid) {
        // A thread. Its process is running a program now, perhaps another than when last read.
        this.readNameNow(leader);
        return false;
      }
      const parent = statusNumber(status, "PPid");
      if (isKernelThread(status, pid, parent)) {
        this.kernelThreads.set(pid, this.listing);
        return false;
      }
      if (parent !== null) this.readNameNow(parent);
      name = statusName(status);
    }
    // Without a name yet it is not watched, so the next listing reads it again.
    if (!name) return false;
    const added: WatchedProcess = {
      pid,
      commPath,
      name: "",
      protected: false,
      lastLook: this.look,
      readAt: this.clock,
      newbornUntil: this.clock + NEWBORN_MS,
      listing: this.listing,
    };
    this.processes.set(pid, added);
    this.takeName(added, name);
    return true;
  }

  private readNameNow(pid: number): void {
    const known = this.processes.get(pid);
    if (known) this.readName(known);
  }

  private readName(known: WatchedProcess): void {
    if (known.lastLook === this.look) return;
    known.lastLook = this.look;
    known.readAt = this.clock;
    const comm = this.read(known.commPath);
    if (comm === null) {
      this.forget(known);
      return;
    }
    this.processes.delete(known.pid);
    this.processes.set(known.pid, known);
    this.takeName(known, comm.trim());
  }

  private takeName(known: WatchedProcess, name: string): void {
    if (!name || name === known.name) return;
    const before = known.name;
    known.name = name;
    const isProtected = classifyProtectedGame(name).protected;
    if (isProtected === known.protected) return;
    known.protected = isProtected;
    this.tell(isProtected ? "spawn" : "exit", known.pid, isProtected ? name : before);
  }

  private forget(known: WatchedProcess): void {
    this.processes.delete(known.pid);
    if (known.protected) this.tell("exit", known.pid, known.name);
  }

  private tell(kind: "spawn" | "exit", pid: number, name: string): void {
    this.onEvent?.({
      kind,
      name,
      pid,
      source: "linux_proc_watcher",
      detectedAtMs: this.nowMs(),
    });
  }

  /** A small `/proc` file, or null when it is gone or may not be read. */
  private read(path: string): string | null {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return null;
    }
    try {
      return this.buffer.toString("utf8", 0, readSync(fd, this.buffer, 0, READ_BYTES, null));
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }
}

function isDigit(byte: number | undefined): boolean {
  return byte !== undefined && byte >= DIGIT_0 && byte <= DIGIT_9;
}

/** The `Name:` line of a `/proc/<pid>/status`, which is its first. */
function statusName(status: string): string {
  const end = status.indexOf("\n");
  const line = end < 0 ? status : status.slice(0, end);
  return line.startsWith("Name:") ? line.slice(5).trim() : "";
}

function statusNumber(status: string, field: string): number | null {
  const at = status.indexOf(`\n${field}:`);
  if (at < 0) return null;
  const value = Number.parseInt(status.slice(at + field.length + 2, at + field.length + 16), 10);
  return Number.isNaN(value) ? null : value;
}

/**
 * Kernel threads are `kthreadd` (2) and its children, and have no memory of their own. Both are
 * asked for: in a container id 2 can be an ordinary program with children.
 */
function isKernelThread(status: string, pid: number, parent: number | null): boolean {
  return (parent === 2 || (pid === 2 && parent === 0)) && !status.includes("\nVmSize:");
}
