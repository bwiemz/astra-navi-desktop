/**
 * Memos for path checks asked for many times in one go. A memory search checks every ref of
 * every hit against the exclusion rules, and the refs share their variants and their leading
 * directories, so the same symlink walk and the same string work were done over and over.
 */

let scope: Map<string, unknown> | null = null;

/**
 * Runs `fn` (synchronous) with the file system's answers remembered until it returns: a path
 * resolved once is not walked again within it. The answers do not outlive `fn`, so a symlink
 * made afterwards is seen by the next check. Only for a batch of read-only checks: code that
 * changes the file system between two checks must not run inside it.
 */
export function withPathCheckMemo<T>(fn: () => T): T {
  if (scope) return fn();
  scope = new Map();
  try {
    return fn();
  } finally {
    scope = null;
  }
}

/** `compute()`, remembered under `kind` and `key` while `withPathCheckMemo` runs. */
export function memoInPathCheckScope<V>(kind: string, key: string, compute: () => V): V {
  if (!scope) return compute();
  const fullKey = `${kind}\0${key}`;
  if (scope.has(fullKey)) return scope.get(fullKey) as V;
  const value = compute();
  scope.set(fullKey, value);
  return value;
}

/**
 * Remembers what a pure function returned for the most recent `maxEntries` inputs. Only for
 * functions of their argument alone, which can be answered from memory at any time.
 */
export class PureStringMemo<V> {
  private readonly entries = new Map<string, V>();
  private readonly maxEntries: number;
  private readonly maxKeyLength: number;

  constructor(maxEntries = 1024, maxKeyLength = 16_384) {
    this.maxEntries = maxEntries;
    this.maxKeyLength = maxKeyLength;
  }

  get(key: string, compute: () => V): V {
    if (key.length > this.maxKeyLength) return compute();
    if (this.entries.has(key)) {
      const hit = this.entries.get(key) as V;
      // Most recently used last, so the oldest is the first to go.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const value = compute();
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, value);
    return value;
  }

  /** What it was asked for can be someone's words: gone when those are erased. */
  clear(): void {
    this.entries.clear();
  }
}
