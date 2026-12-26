import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { lazySchema } from "../src/shared/lazySchema.ts";
import { listTsFiles, REPO_ROOT } from "./helpers/moduleGraph.ts";

/** Every schema the program makes lazily, as the modules below load. */
const made = vi.hoisted(() => [] as { schema: unknown; wasBuilt: () => boolean }[]);

vi.mock("../src/shared/lazySchema.ts", async (importActual) => {
  const actual = await importActual<{ lazySchema: typeof lazySchema }>();
  return {
    lazySchema: <T extends z.ZodType>(make: () => T): T => {
      let built = false;
      const schema = actual.lazySchema(() => {
        built = true;
        return make();
      });
      made.push({ schema, wasBuilt: () => built });
      return schema;
    },
  };
});

const makePet = () =>
  z
    .object({
      name: z.string().min(1),
      kind: z.enum(["cat", "dog"]),
      legs: z.number().int().default(4),
    })
    .strict();

describe("lazySchema", () => {
  it("builds the schema at its first use, once", () => {
    const make = vi.fn(makePet);
    const Pet = lazySchema(make);
    const Home = z.object({ pets: z.array(Pet).max(3) });
    expect(make).not.toHaveBeenCalled();
    expect(Home.parse({ pets: [{ name: "Mimi", kind: "cat" }] })).toEqual({
      pets: [{ name: "Mimi", kind: "cat", legs: 4 }],
    });
    Pet.parse({ name: "Rex", kind: "dog", legs: 3 });
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("refuses what the schema itself refuses, in the same words", () => {
    const eager = z.object({ pet: makePet(), other: makePet().optional() });
    const Pet = lazySchema(makePet);
    const lazy = z.object({ pet: Pet, other: Pet.optional() });
    for (const input of [
      {},
      { pet: { name: "", kind: "cat" } },
      { pet: { name: "x", kind: "bird", wings: 2 } },
      { pet: { name: "x", kind: "cat" }, other: { name: 3 } },
    ]) {
      const wanted = eager.safeParse(input);
      const got = lazy.safeParse(input);
      expect(got.success).toBe(false);
      expect(got.error?.issues).toEqual(wanted.error?.issues);
    }
  });

  it("can be used in every way the schema itself can", () => {
    const Pet = lazySchema(makePet);
    expect(Pet).toBeInstanceOf(z.ZodObject);
    expect("shape" in Pet).toBe(true);
    expect(Object.keys(Pet)).toEqual(Object.keys(makePet()));
    expect(Pet.shape.kind.options).toEqual(["cat", "dog"]);
    expect(Pet.extend({ age: z.number() }).parse({ name: "a", kind: "cat", age: 1 }).age).toBe(1);
    expect(Pet.pick({ name: true }).parse({ name: "a" })).toEqual({ name: "a" });
    expect(Pet.partial().parse({})).toEqual({ legs: 4 });
    const Kind = lazySchema(() => z.enum(["a", "b"]));
    expect(z.record(Kind, z.number()).parse({ a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
    const One = lazySchema(() => z.object({ type: z.literal("one"), n: z.number() }));
    const Two = lazySchema(() => z.object({ type: z.literal("two"), s: z.string() }));
    const Either = lazySchema(() => z.discriminatedUnion("type", [One, Two]));
    expect(Either.parse({ type: "two", s: "x" })).toEqual({ type: "two", s: "x" });
    expect(Either.safeParse({ type: "one", s: "x" }).success).toBe(false);
    expect(new Map([[Pet, 1]]).get(Pet)).toBe(1);
  });

  it("keeps descriptions, which zod files under the schema's identity", () => {
    const Name = () => z.string().describe("what it is called");
    const Pet = (name: z.ZodType) => z.object({ name }).describe("an animal");
    const wanted = z.toJSONSchema(z.object({ pet: Pet(Name()) }));
    const lazy = lazySchema(() => Pet(lazySchema(Name)));
    expect(z.toJSONSchema(z.object({ pet: lazy }))).toEqual(wanted);
    expect(JSON.stringify(wanted)).toContain("what it is called");
    expect(z.toJSONSchema(lazySchema(() => Pet(Name())))).toEqual(z.toJSONSchema(Pet(Name())));
  });

  it("says what is wrong with a schema each time it is used", () => {
    const Broken = lazySchema((): z.ZodType => {
      throw new Error("no such part");
    });
    expect(() => Broken.parse(1)).toThrow("no such part");
    expect(() => Broken.parse(1)).toThrow("no such part");
  });
});

describe("the lazy schemas of the program", () => {
  const files = listTsFiles("src").filter(
    (file) =>
      file !== "src/shared/lazySchema.ts" &&
      readFileSync(join(REPO_ROOT, file), "utf8").includes("lazySchema(() =>"),
  );

  // A mistake in one would otherwise show only when something first uses it.
  it("can all be built, and few are by loading their modules", async () => {
    made.length = 0;
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) await import(join(REPO_ROOT, file));
    const uses = files.reduce(
      (sum, file) =>
        sum + (readFileSync(join(REPO_ROOT, file), "utf8").match(/lazySchema\(\(\) =>/g)?.length ?? 0),
      0,
    );
    expect(made.length).toBe(uses);
    expect(made.filter(({ wasBuilt }) => wasBuilt()).length).toBeLessThan(made.length / 4);
    for (const { schema } of made) {
      expect((schema as z.ZodType)._zod.def.type).toBeTypeOf("string");
    }
  }, 60_000);
});
