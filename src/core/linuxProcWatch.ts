import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { classifyProtectedGame } from "./antiCheatGuard.ts";
import type { OsProcessEvent, OsProcessEventSource } from "./gameWatch.ts";

/** Default interval of the Linux process look (zero memory reads; <= 250 ms lockout). */
export const DEFAULT_LINUX_PROC_SCAN_MS = 50;

/** Every process's name is read again at least this often, whatever the counter says. */
const FULL_SWEEP_MS = 1_000;
/** A new process often takes its real name by exec, or by naming itself, within seconds. */
const YOUNG_MS = 5_000;
/** For this long after it is first seen its name is read at every look, then every fourth. */
const NEWBORN_MS = 1_000;
const YOUNG_LOOK_EVERY = 4;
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
  /** Looks (by number) at which its name was last read, and until which it counts as young. */
  lastLook: number;
  newbornUntil: number;
  youngUntil: number;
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
 * stays (exec, or a program naming itself), so names are read again:
 *  - at every look while a process is new, and for as long as it is a protected one,
 *  - when a process gains a thread or a child, which a game does as soon as it runs,
 *  - every second for all of them, which also finds whatever the counter did not tell of.
 * Kernel threads can never become a program and are left out. Where there is no counter to
 * believe (a container that answers `/proc/loadavg` itself), `/proc` is listed at every look.
 */
export class LinuxProcRapidWatcher implements OsProcessEventSource {
  private readonly procRoot: string;
  private readonly scanIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly sweepEvery: number;
  private readonly newbornLooks: number;
  private readonly youngLooks: number;
  private readonly buffer = Buffer.allocUnsafe(READ_BYTES);
  private timer: NodeJS.Timeout | null = null;
  private onEvent: ((event: OsProcessEvent) => void) | null = null;
  private loadavg: number | null = null;
  private counterBelieved = true;
  /** New processes the counter told of, and ones only the sweep found. */
  private told = 0;
  private missed = 0;
  /** The last id given out as of the last look; null until one was read. */
  private newest: number | null = null;
  private look = 0;
  private listing = 0;
  private readonly processes = new Map<number, WatchedProcess>();
  /** Kernel threads, with the last listing each was in. */
  private readonly kernelThreads = new Map<number, number>();
  private readonly young = new Set<WatchedProcess>();
  /** Protected processes running now, by id: re-read at every look, so their end is told at once. */
  private readonly locked = new Map<number, WatchedProcess>();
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
    this.sweepEvery = Math.ceil(FULL_SWEEP_MS / this.scanIntervalMs);
    this.newbornLooks = Math.ceil(NEWBORN_MS / this.scanIntervalMs);
    this.youngLooks = Math.ceil(YOUNG_MS / this.scanIntervalMs);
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
    this.young.clear();
    this.locked.clear();
    this.pending = [];
    this.newest = null;
    this.counterBelieved = true;
    this.told = 0;
    this.missed = 0;
    this.look = 0;
    this.listing = 0;
    this.onEvent = null;
  }

  /** One look; emits spawn/exit deltas for protected processes. */
  scanOnce(): void {
    if (!this.onEvent) return;
    this.look += 1;
    const before = this.newest;
    const newest = this.counterBelieved ? this.readNewestId() : null;
    this.newest = newest;
    const sweepDue = this.look % this.sweepEvery === 1;

    if (newest === null || before === null) {
      this.list(sweepDue || before === null, null);
    } else if (newest < before || newest - before > MOST_NEW_TASKS) {
      // Ids started again from the bottom, or too many are new: any of them may be a new process.
      this.kernelThreads.clear();
      for (const known of this.processes.values()) this.markYoung(known);
      this.list(true, null);
    } else {
      const retry = this.pending;
      this.pending = [];
      for (const pid of retry) if (this.readNewTask(pid, true)) this.told += 1;
      for (let pid = before + 1; pid <= newest; pid += 1) {
        if (this.readNewTask(pid, false)) this.told += 1;
      }
      if (sweepDue) this.list(true, newest);
    }

    for (const known of this.young) {
      if (this.look > known.youngUntil || this.processes.get(known.pid) !== known) {
        this.young.delete(known);
      } else if (this.look <= known.newbornUntil || this.look % YOUNG_LOOK_EVERY === 0) {
        this.readName(known);
      }
    }
    for (const known of this.locked.values()) this.readName(known);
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
   * Goes through `/proc`: tells of processes gone, and reads the ones not known yet, or with
   * `everyName` the name of each. `newest` is the last id the counter gave for this look, or null
   * when it is not to be judged: a process up to it that is still unknown is one it missed.
   */
  private list(everyName: boolean, newest: number | null): void {
    let entries: string[];
    try {
      entries = readdirSync(this.procRoot);
    } catch {
      return;
    }
    this.listing += 1;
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
        if (everyName) this.readName(known);
        continue;
      }
      const found = this.readNewTask(pid, true);
      if (found && newest !== null && pid <= newest && !this.pending.includes(pid)) this.missed += 1;
    }
    if (this.missed >= MISSES_BEFORE_DISTRUST && this.missed > this.told) this.counterBelieved = false;
    for (const known of this.processes.values()) {
      if (known.listing !== this.listing) this.forget(known);
    }
    for (const [pid, listing] of this.kernelThreads) {
      if (listing !== this.listing) this.kernelThreads.delete(pid);
    }
  }

  /** Reads a task not known yet. True when it is a process that is now watched. */
  private readNewTask(pid: number, lastTry: boolean): boolean {
    this.kernelThreads.delete(pid);
    const known = this.processes.get(pid);
    if (known) {
      // Seen by a listing before the counter told of it, or its number was given out again.
      this.markYoung(known);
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
      newbornUntil: 0,
      youngUntil: 0,
      listing: this.listing,
    };
    this.processes.set(pid, added);
    this.markYoung(added);
    this.takeName(added, name);
    return true;
  }

  private markYoung(known: WatchedProcess): void {
    known.newbornUntil = this.look + this.newbornLooks;
    known.youngUntil = this.look + this.youngLooks;
    this.young.add(known);
  }

  private readNameNow(pid: number): void {
    const known = this.processes.get(pid);
    if (known) this.readName(known);
  }

  private readName(known: WatchedProcess): void {
    if (known.lastLook === this.look) return;
    known.lastLook = this.look;
    const comm = this.read(known.commPath);
    if (comm === null) this.forget(known);
    else this.takeName(known, comm.trim());
  }

  private takeName(known: WatchedProcess, name: string): void {
    if (!name || name === known.name) return;
    const before = known.name;
    known.name = name;
    const isProtected = classifyProtectedGame(name).protected;
    if (isProtected === known.protected) return;
    known.protected = isProtected;
    if (isProtected) this.locked.set(known.pid, known);
    else this.locked.delete(known.pid);
    this.tell(isProtected ? "spawn" : "exit", known.pid, isProtected ? name : before);
  }

  private forget(known: WatchedProcess): void {
    this.processes.delete(known.pid);
    this.young.delete(known);
    if (!known.protected) return;
    this.locked.delete(known.pid);
    this.tell("exit", known.pid, known.name);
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
