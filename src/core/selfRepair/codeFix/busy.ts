/**
 * Whether she is fixing her own code right now, per data folder. Memory dreaming reads it and
 * does not start while a fix works: the two share the slot when he is away, and dreaming goes
 * first. Keyed by the data folder, so two daemons in one process (tests) never share the flag.
 */
import { resolve } from "node:path";

const working = new Set<string>();

export function markCodeFixWorking(dataDir: string, on: boolean): void {
  const key = resolve(dataDir);
  if (on) working.add(key);
  else working.delete(key);
}

export function isCodeFixWorking(dataDir: string): boolean {
  return working.has(resolve(dataDir));
}
