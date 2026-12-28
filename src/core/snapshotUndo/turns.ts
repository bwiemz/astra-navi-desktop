/** How many files are worked on at once: enough that the disk never waits, few enough to stop. */
export const AT_ONCE = 8;

/**
 * Does `work` for each of `items`, a few at a time and in their order. The first error ends it,
 * and is thrown once none of them is at work any more.
 */
export async function inTurns<T>(
  items: readonly T[],
  work: (item: T, index: number) => Promise<void>,
  atOnce = AT_ONCE,
): Promise<void> {
  let next = 0;
  let failed: { error: unknown } | null = null;
  const worker = async (): Promise<void> => {
    while (next < items.length && failed === null) {
      const index = next;
      next += 1;
      try {
        await work(items[index] as T, index);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, worker));
  const first = failed as { error: unknown } | null;
  if (first) throw first.error;
}

export type Breathe = () => Promise<void> | undefined;

/** Lets everything else have its turn whenever this thread was held for `ms`. */
export function breather(ms = 25): Breathe {
  let since = performance.now();
  return () => {
    if (performance.now() - since < ms) return undefined;
    return new Promise((resolve) => {
      setImmediate(() => {
        since = performance.now();
        resolve();
      });
    });
  };
}

/** So many entries are made to text at once. */
const TEXT_AT_ONCE = 1_000;

/**
 * What `JSON.stringify` makes of `value`, in turns: the record of a folder with tens of thousands
 * of files is long, and nothing else would run meanwhile. The long lists are at most `depth` down.
 */
export async function textInTurns(
  value: unknown,
  breathe = breather(),
  depth = 3,
): Promise<string | undefined> {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const list = Array.isArray(value);
  const entries = Object.entries(value);
  const parts: string[] = [];
  if (depth === 0 || entries.length > TEXT_AT_ONCE) {
    for (let from = 0; from < entries.length; from += TEXT_AT_ONCE) {
      const some = entries.slice(from, from + TEXT_AT_ONCE);
      const text = JSON.stringify(
        list ? some.map(([, item]) => item as unknown) : Object.fromEntries(some),
      );
      if (text.length > 2) parts.push(text.slice(1, -1));
      await breathe();
    }
  } else {
    for (const [key, item] of entries) {
      const text = await textInTurns(item, breathe, depth - 1);
      if (list) parts.push(text ?? "null");
      else if (text !== undefined) parts.push(`${JSON.stringify(key)}:${text}`);
    }
  }
  return list ? `[${parts.join(",")}]` : `{${parts.join(",")}}`;
}
