import { types } from "node:util";

/** One string found in memory: the field of the object with a class that leads to it. */
export interface HeldString {
  /** "MemoryStore.rules": the class that keeps it, and the field it is under. */
  readonly at: string;
  readonly text: string;
}

const PLAIN = new Set(["Object", "Array", "Map", "Set", ""]);

const classOf = (value: object): string => {
  const named = (Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null)
    ?.constructor?.name;
  return typeof named === "string" ? named : "";
};

/**
 * Every object that can be reached from `root` by fields and by the entries of lists, sets and
 * maps, each once. What only a function has in its scope is not reached, and no getter is called.
 */
export function eachHeld(
  root: object,
  visit: (value: unknown, at: string, holder: object) => void,
): void {
  const seen = new Set<object>([root]);
  const open: { value: object; at: string }[] = [{ value: root, at: classOf(root) }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { value, at } = next;
    const go = (child: unknown, field: string): void => {
      const path = PLAIN.has(classOf(value)) ? at : `${classOf(value)}.${field}`;
      visit(child, path, value);
      if (typeof child !== "object" || child === null || seen.has(child)) return;
      if (ArrayBuffer.isView(child) || types.isProxy(child)) return;
      seen.add(child);
      open.push({ value: child, at: path });
    };
    if (value instanceof Map) {
      for (const [key, entry] of value as Map<unknown, unknown>) {
        go(key, "");
        go(entry, "");
      }
    }
    if (value instanceof Set) for (const entry of value as Set<unknown>) go(entry, "");
    for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      visit(key, PLAIN.has(classOf(value)) ? at : `${classOf(value)}.${key}`, value);
      if ("value" in field) go(field.value, key);
    }
  }
}

/** Every string reached from `root` that `holds`, also as the name of a field. */
export function heldStrings(root: object, holds: (text: string) => boolean): HeldString[] {
  const found: HeldString[] = [];
  eachHeld(root, (value, at) => {
    if (typeof value === "string" && holds(value)) found.push({ at, text: value });
  });
  return found;
}
