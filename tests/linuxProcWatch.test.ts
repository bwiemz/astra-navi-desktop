import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OS_PROCESS_LOCKOUT_BUDGET_MS, type OsProcessEvent } from "../src/core/gameWatch.ts";
import { DEFAULT_LINUX_PROC_SCAN_MS, LinuxProcRapidWatcher } from "../src/core/linuxProcWatch.ts";

const LOOKS_PER_SECOND = 1_000 / DEFAULT_LINUX_PROC_SCAN_MS;
/** With one to spare: a look falls due up to one interval after the change. */
const LOOKS_WITHIN_BUDGET = OS_PROCESS_LOCKOUT_BUDGET_MS / DEFAULT_LINUX_PROC_SCAN_MS - 1;

/** A `/proc` of our own, with a clock that only moves when the test looks. */
class FakeProc {
  readonly root = mkdtempSync(join(tmpdir(), "astra-proc-"));
  private last = 0;
  private now = 0;
  readonly events: string[] = [];
  readonly watcher = new LinuxProcRapidWatcher({ procRoot: this.root, nowMs: () => this.now });

  counter(last: number): void {
    this.last = last;
    writeFileSync(join(this.root, "loadavg"), `0.10 0.20 0.30 1/600 ${last}\n`);
  }

  /** A task as the kernel shows it; `leader` makes it a thread, which no listing shows. */
  task(
    pid: number,
    name: string,
    options: { parent?: number; leader?: number; kernel?: boolean; untold?: boolean } = {},
  ): void {
    const dir = join(this.root, String(pid));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "comm"), `${name}\n`);
    writeFileSync(
      join(dir, "status"),
      `Name:\t${name}\nUmask:\t0022\nState:\tS (sleeping)\nTgid:\t${options.leader ?? pid}\nNgid:\t0\n` +
        `Pid:\t${pid}\nPPid:\t${options.parent ?? 1}\nTracerPid:\t0\n` +
        (options.kernel ? "" : "VmPeak:\t  100 kB\nVmSize:\t  100 kB\n"),
    );
    if (!options.untold && pid > this.last) this.counter(pid);
  }

  /** The program under an id that stays: exec, or a program naming itself. */
  rename(pid: number, name: string): void {
    writeFileSync(join(this.root, String(pid), "comm"), `${name}\n`);
  }

  gone(pid: number): void {
    rmSync(join(this.root, String(pid)), { recursive: true });
  }

  start(): void {
    this.watcher.start((event: OsProcessEvent) => {
      this.events.push(`${event.kind} ${event.pid} ${event.name}`);
    });
    // Looks are taken by the test; the timer only keeps its place.
    const { timer } = this.watcher as unknown as { timer: NodeJS.Timeout };
    clearInterval(timer);
  }

  /** `apartMs` is the wait before each: longer than usual where the main thread has other work. */
  looks(count: number, apartMs = DEFAULT_LINUX_PROC_SCAN_MS): void {
    for (let i = 0; i < count; i += 1) {
      this.now += apartMs;
      this.watcher.scanOnce();
    }
  }
}

describe("the Linux process look", () => {
  let proc: FakeProc;
  beforeEach(() => {
    proc = new FakeProc();
    proc.counter(10);
    proc.task(1, "systemd");
    proc.task(2, "kthreadd", { parent: 0, kernel: true });
    proc.task(3, "kworker/0:0", { parent: 2, kernel: true });
    proc.task(10, "bash");
  });
  afterEach(() => {
    proc.watcher.stop();
    rmSync(proc.root, { recursive: true, force: true });
  });

  it("tells at the next look of a protected program that started, and of its end", () => {
    proc.start();
    proc.task(11, "firefox");
    proc.task(12, "r5apex.exe");
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 12 r5apex.exe"]);
    proc.looks(40);
    expect(proc.events).toHaveLength(1);
    proc.gone(12);
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 12 r5apex.exe", "exit 12 r5apex.exe"]);
  });

  it("tells of one that was running before the watch began", () => {
    proc.task(9, "cs2");
    proc.start();
    expect(proc.events).toEqual(["spawn 9 cs2"]);
  });

  it("sees a new process take a protected name within the lockout budget, for its first seconds", () => {
    proc.start();
    proc.task(11, "wine64-preloader");
    proc.looks(4 * LOOKS_PER_SECOND);
    proc.rename(11, "VALORANT-Win64-");
    proc.looks(4);
    expect(proc.events).toEqual(["spawn 11 VALORANT-Win64-"]);
  });

  it("sees an old process become a protected program at its first thread or child", () => {
    proc.start();
    proc.looks(10 * LOOKS_PER_SECOND + 1);
    proc.rename(10, "cs2");
    proc.looks(1);
    expect(proc.events).toEqual([]);
    proc.task(11, "cs2-worker", { leader: 10 });
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 10 cs2"]);

    proc.rename(1, "dayz");
    proc.task(12, "helper", { parent: 1 });
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 10 cs2", "spawn 1 dayz"]);
  });

  it("sees an old process become a protected program within the lockout budget when it starts nothing", () => {
    proc.start();
    proc.looks(10 * LOOKS_PER_SECOND);
    proc.rename(10, "cs2");
    proc.looks(LOOKS_WITHIN_BUDGET);
    expect(proc.events).toEqual(["spawn 10 cs2"]);
    proc.rename(10, "bash");
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 10 cs2", "exit 10 cs2"]);
  });

  it("does not take a thread's name for a program's", () => {
    proc.start();
    proc.task(11, "eac", { leader: 10 });
    // A listing never shows a thread, so its folder goes before the next sweep.
    proc.looks(1);
    proc.gone(11);
    proc.looks(2 * LOOKS_PER_SECOND);
    expect(proc.events).toEqual([]);
  });

  it("waits one look for a task whose number was given out before it was there", () => {
    proc.start();
    proc.counter(11);
    proc.looks(1);
    proc.task(11, "cs2", { untold: true });
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 11 cs2"]);
  });

  it("looks at everything again when the numbers start from the bottom or many are new", () => {
    proc.start();
    proc.looks(2);
    proc.task(4, "cs2", { untold: true });
    proc.counter(5);
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 4 cs2"]);

    proc.task(900, "dayz");
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 4 cs2", "spawn 900 dayz"]);
  });

  it("tells once of a process a listing found before the counter told of it", () => {
    proc.start();
    proc.looks(LOOKS_PER_SECOND - 1);
    proc.task(11, "cs2", { untold: true });
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 11 cs2"]);
    proc.counter(11);
    proc.looks(2);
    expect(proc.events).toEqual(["spawn 11 cs2"]);
  });

  it("keeps to the lockout budget whatever the number of the process", () => {
    const old = [11, 12, 13, 14, 15];
    for (const pid of old) proc.task(pid, "bash");
    proc.start();
    proc.looks(10 * LOOKS_PER_SECOND);
    for (const pid of old) proc.rename(pid, "cs2");
    proc.looks(LOOKS_WITHIN_BUDGET);
    expect(proc.events.toSorted()).toEqual(old.map((pid) => `spawn ${pid} cs2`));
  });

  it("keeps to the lockout budget at a slower pace of looking", () => {
    const slow = new LinuxProcRapidWatcher({ procRoot: proc.root, scanIntervalMs: 125 });
    const seen: string[] = [];
    slow.start((event) => seen.push(`${event.kind} ${event.pid}`));
    clearInterval((slow as unknown as { timer: NodeJS.Timeout }).timer);
    for (let look = 0; look < 80; look += 1) slow.scanOnce();
    proc.rename(10, "cs2");
    slow.scanOnce();
    expect(seen).toEqual(["spawn 10"]);
    slow.stop();
  });

  it.each([55, 60, 80, 110, 125, 200])(
    "keeps to the lockout budget when the looks come %i ms apart, whenever a program changes",
    (apart) => {
      const old = Array.from({ length: 40 }, (_, i) => 100 + i);
      for (const pid of old) proc.task(pid, "bash");
      proc.start();
      proc.looks(100, apart);
      for (const pid of old) {
        proc.rename(pid, "cs2");
        proc.looks(Math.floor(OS_PROCESS_LOCKOUT_BUDGET_MS / apart), apart);
        expect(proc.events.at(-1)).toBe(`spawn ${pid} cs2`);
      }
    },
  );

  it("reads each program five times a second while nothing starts, also after looks came late", () => {
    for (let pid = 100; pid < 160; pid += 1) proc.task(pid, `app${pid}`);
    proc.start();
    proc.looks(10 * LOOKS_PER_SECOND + 1);
    // The 62 programs, a quarter of them at each look, and never the kernel's own threads.
    const aSecond = (): number => countReads(proc.watcher, () => proc.looks(LOOKS_PER_SECOND));
    expect(aSecond()).toBe(62 * 5);
    expect(countReads(proc.watcher, () => proc.looks(5, 200))).toBe(62 * 5);
    proc.looks(LOOKS_PER_SECOND);
    expect(aSecond()).toBe(62 * 5);
  });

  it("lists every process at every look where the counter is not there or does not tell the truth", () => {
    proc.start();
    proc.looks(1);
    // A container that makes up its own loadavg: the number never moves.
    for (const pid of [5, 6, 7]) proc.task(pid, `app${pid}`, { untold: true });
    proc.looks(LOOKS_PER_SECOND);
    proc.task(8, "cs2", { untold: true });
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 8 cs2"]);
    proc.watcher.stop();

    rmSync(join(proc.root, "loadavg"));
    proc.events.length = 0;
    proc.gone(8);
    proc.start();
    proc.task(12, "dayz", { untold: true });
    rmSync(join(proc.root, "loadavg"), { force: true });
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 12 dayz"]);
  });

  it("gives up a counter that is always behind the numbers of what starts", () => {
    proc.start();
    for (const pid of [5_001, 5_002, 5_003]) proc.task(pid, `app${pid}`, { untold: true });
    proc.looks(LOOKS_PER_SECOND + 1);
    proc.task(5_004, "cs2", { untold: true });
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 5004 cs2"]);
  });

  it("goes on believing a counter that tells a moment later of what a listing found", () => {
    proc.start();
    for (let second = 0; second < 5; second += 1) {
      proc.looks(LOOKS_PER_SECOND - 1);
      const pid = 11 + second;
      proc.task(pid, "app", { untold: true });
      proc.looks(1);
      proc.counter(pid);
    }
    proc.looks(1);
    proc.task(300, "cs2", { untold: true });
    proc.looks(1);
    // Not told of, so it waits for the next listing: the counter is still what is asked.
    expect(proc.events).toEqual([]);
  });

  it("reads a program again when its name could not be read at first", () => {
    rmSync(join(proc.root, "loadavg"));
    proc.start();
    mkdirSync(join(proc.root, "77"));
    proc.looks(1);
    writeFileSync(join(proc.root, "77", "comm"), "");
    proc.looks(1);
    expect(proc.events).toEqual([]);
    proc.rename(77, "cs2");
    proc.looks(1);
    expect(proc.events).toEqual(["spawn 77 cs2"]);
  });
});

function countReads(watcher: LinuxProcRapidWatcher, during: () => void): number {
  const inside = watcher as unknown as { read(path: string): string | null };
  const read = inside.read.bind(watcher);
  let reads = 0;
  inside.read = (path) => {
    reads += 1;
    return read(path);
  };
  during();
  return reads;
}
