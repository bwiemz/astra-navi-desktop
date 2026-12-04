/**
 * How long something kept this thread's event loop busy, rather than how long it took.
 *
 * A wall-clock bound on an in-process request also counts every moment the machine spent on
 * other things (another test suite, a build, a busy CI runner), so it fails on a loaded
 * machine without anything being wrong. Process CPU time is no better: it also counts V8's
 * compiler and garbage-collector helper threads, which ran to about 1.6x the main thread's time
 * on a first request here. What a CPU-exhaustion guard is about is work that blocks the event
 * loop, and that is the CPU time of the thread running it: this one, since the servers under
 * test run in-process. Work handed to libuv's thread pool does not block the loop and is not
 * counted. Use it only when the work under test runs on this thread (servers started
 * in-process, not child processes).
 */
export interface CpuTimed<T> {
  readonly value: T;
  /** User plus system CPU time this thread used while `fn` ran, in ms. */
  readonly cpuMs: number;
  /** Wall-clock time, in ms: for messages, not for bounds. */
  readonly wallMs: number;
}

export async function measureCpuTime<T>(fn: () => Promise<T>): Promise<CpuTimed<T>> {
  const wallStart = performance.now();
  const cpuStart = process.threadCpuUsage();
  const value = await fn();
  const used = process.threadCpuUsage(cpuStart);
  return {
    value,
    cpuMs: (used.user + used.system) / 1000,
    wallMs: performance.now() - wallStart,
  };
}
