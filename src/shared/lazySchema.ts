import { z } from "zod";

/**
 * A zod schema that is built the first time it is used instead of when its module loads. Her
 * programs load hundreds and use a fifth of them; each built one keeps some kilobytes.
 *
 * What is returned stands for the schema everywhere: it is read, called, nested in other schemas
 * and checked with `instanceof` as the real one, at about half a microsecond more for each nested
 * schema of a parse. A mistake in the schema itself is thrown at its first use, not at the start,
 * so `tests/lazySchema.test.ts` builds every one there is.
 *
 * Not for what every start uses anyway (the schemas of config.json).
 */
export function lazySchema<T extends z.ZodType>(make: () => T): T {
  let built: T | undefined;
  const real = (): T => {
    if (built === undefined) {
      built = make();
      // Descriptions are kept by the schema's identity, and this stand-in has its own.
      const told = z.globalRegistry.get(built);
      if (told) z.globalRegistry.add(standIn, told);
    }
    return built;
  };
  const standIn: T = new Proxy({} as T, {
    get: (_target, key) => Reflect.get(real(), key),
    set: (_target, key, value) => Reflect.set(real(), key, value),
    has: (_target, key) => Reflect.has(real(), key),
    getPrototypeOf: () => Reflect.getPrototypeOf(real()),
    ownKeys: () => Reflect.ownKeys(real()),
    getOwnPropertyDescriptor: (_target, key) => {
      const found = Reflect.getOwnPropertyDescriptor(real(), key);
      // A proxy may only name a fixed property that its own target has too.
      return found && { ...found, configurable: true };
    },
  });
  return standIn;
}
