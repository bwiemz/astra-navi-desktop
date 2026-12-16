import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkOutcome,
  LessonRefusedError,
  matchesPattern,
  validateOutcomeAtSave,
  type OutcomeDeps,
  type OutcomeFs,
} from "../src/core/lessonOutcome.ts";
import type { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";

interface FakeEntry {
  size: number;
  mtimeMs: number;
  kind?: "file" | "link" | "dir";
}
type Looks = FakeEntry[]; // the answers to successive lstat calls on one path

function makeFs(opts: {
  folder?: string;
  names?: string[];
  entries?: Record<string, Looks | FakeEntry>;
  links?: Record<string, string>;
  realpathError?: string;
}): { fs: OutcomeFs; calls: string[]; readdirArgs: string[] } {
  const calls: string[] = [];
  const readdirArgs: string[] = [];
  const seen: Record<string, number> = {};
  const fs: OutcomeFs = {
    realpath: async (p) => {
      calls.push("realpath");
      if (opts.realpathError) {
        throw Object.assign(new Error("nope"), { code: opts.realpathError });
      }
      return opts.links?.[p] ?? p;
    },
    readdir: async (p) => {
      calls.push("readdir");
      readdirArgs.push(p);
      return opts.names ?? [];
    },
    lstat: async (p) => {
      calls.push("lstat");
      const raw = opts.entries?.[p];
      if (raw === undefined) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      const looks = Array.isArray(raw) ? raw : [raw];
      const i = seen[p] ?? 0;
      seen[p] = i + 1;
      const e = looks[Math.min(i, looks.length - 1)] as FakeEntry;
      const kind = e.kind ?? "file";
      return {
        isFile: () => kind === "file",
        isSymbolicLink: () => kind === "link",
        isDirectory: () => kind === "dir",
        size: e.size,
        mtimeMs: e.mtimeMs,
      };
    },
  };
  return { fs, calls, readdirArgs };
}

const STUB_POLICY = (blocked: boolean): (() => ExclusionPolicy | null) => {
  const policy = { isExcluded: () => blocked } as unknown as ExclusionPolicy;
  return () => policy;
};

function deps(fs: OutcomeFs, over: Partial<OutcomeDeps> = {}): OutcomeDeps & { waits: number[] } {
  const waits: number[] = [];
  return {
    fs,
    dataDir: "/data/astra",
    exclusionPolicy: STUB_POLICY(false),
    wait: async (ms) => {
      waits.push(ms);
    },
    platform: "linux",
    insideDataDir: async () => false,
    ...over,
    waits,
  };
}

const DIR: FakeEntry = { size: 0, mtimeMs: 0, kind: "dir" };

async function refusal(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LessonRefusedError);
  expect((err as Error).name).toBe("LessonRefusedError");
  return (err as Error).message;
}

const NO_FOLDER = "Pick a folder that exists.";
const NO_PATTERN = "Use a file name pattern such as *.fbx.";

describe("validateOutcomeAtSave", () => {
  const good = { folder: "/home/alice/Exports", pattern: "*.fbx" };
  const goodFs = () => makeFs({ entries: { "/home/alice/Exports": DIR } }).fs;

  it("accepts a good folder and trimmed pattern", async () => {
    const out = await validateOutcomeAtSave({ ...good, pattern: "  *.fbx " }, deps(goodFs()));
    expect(out).toEqual({ kind: "file", folder: "/home/alice/Exports", pattern: "*.fbx" });
  });

  it("refuses a relative folder", async () => {
    const msg = await refusal(
      validateOutcomeAtSave({ ...good, folder: "Exports" }, deps(goodFs())),
    );
    expect(msg).toBe(NO_FOLDER);
  });

  it("refuses a missing folder", async () => {
    const { fs } = makeFs({ realpathError: "ENOENT" });
    expect(await refusal(validateOutcomeAtSave(good, deps(fs)))).toBe(NO_FOLDER);
  });

  it("refuses a file instead of a folder", async () => {
    const { fs } = makeFs({ entries: { "/home/alice/Exports": { size: 5, mtimeMs: 1 } } });
    expect(await refusal(validateOutcomeAtSave(good, deps(fs)))).toBe(NO_FOLDER);
  });

  it("refuses an excluded folder", async () => {
    const msg = await refusal(
      validateOutcomeAtSave(good, deps(goodFs(), { exclusionPolicy: STUB_POLICY(true) })),
    );
    expect(msg).toBe("She keeps out of that folder, so she can't check it.");
  });

  it("refuses a folder inside her data folder", async () => {
    const msg = await refusal(
      validateOutcomeAtSave(good, deps(goodFs(), { insideDataDir: async () => true })),
    );
    expect(msg).toBe("That's one of her own folders. Pick a folder of yours.");
  });

  it("refuses a bad pattern", async () => {
    const bad = ["*", "a/b.fbx", "..fbx", "x\\y", "a".repeat(65), "*.fb$", "", "  ", "?*"];
    for (const pattern of bad) {
      expect(await refusal(validateOutcomeAtSave({ ...good, pattern }, deps(goodFs())))).toBe(
        NO_PATTERN,
      );
    }
  });

  it("allows unicode letters and the permitted punctuation, up to 64", async () => {
    for (const pattern of ["héro v-2_?.glb", "模型*.fbx", "a".repeat(64)]) {
      const out = await validateOutcomeAtSave({ ...good, pattern }, deps(goodFs()));
      expect(out.pattern).toBe(pattern);
    }
  });

  it("stores the realpath of a link", async () => {
    const { fs } = makeFs({
      links: { "/home/alice/link": "/home/alice/Real" },
      entries: { "/home/alice/Real": DIR },
    });
    const out = await validateOutcomeAtSave(
      { folder: "/home/alice/link", pattern: "*.fbx" },
      deps(fs),
    );
    expect(out.folder).toBe("/home/alice/Real");
  });
});

describe("matchesPattern", () => {
  it("is case-sensitive on linux, not on win32 or darwin", () => {
    expect(matchesPattern("Hero.fbx", "*.fbx", "linux")).toBe(true);
    expect(matchesPattern("Hero.FBX", "*.fbx", "linux")).toBe(false);
    expect(matchesPattern("Hero.FBX", "*.fbx", "win32")).toBe(true);
    expect(matchesPattern("Hero.FBX", "*.fbx", "darwin")).toBe(true);
  });
  it("handles ? and anchors the whole name", () => {
    expect(matchesPattern("hero_v2.glb", "hero_v?.glb", "linux")).toBe(true);
    expect(matchesPattern("hero_v22.glb", "hero_v?.glb", "linux")).toBe(false);
    expect(matchesPattern("x.fbx.bak", "*.fbx", "linux")).toBe(false);
  });
  it("treats regex characters literally", () => {
    expect(matchesPattern("a+b.fbx", "a+b.fbx", "linux")).toBe(true);
    expect(matchesPattern("a-b (1).fbx", "a-b (1).fbx", "win32")).toBe(true);
    expect(matchesPattern("aab.fbx", "a+b.fbx", "linux")).toBe(false);
    expect(matchesPattern("axfbx", "a.fbx", "linux")).toBe(false);
  });
  it("matches * as any run (empty too), ? as exactly one character, and runs of * as one", () => {
    const cases: [string, string, boolean][] = [
      ["hero.fbx", "hero*.fbx", true],
      ["hero_final.fbx", "hero*.fbx", true],
      ["hero.fbx", "*hero*", true],
      ["hero.fbx", "h***o.fbx", true],
      ["hero.fbx", "**.fbx", true],
      ["hero.fbx", "?ero.fbx", true],
      ["ero.fbx", "?ero.fbx", false],
      ["hhero.fbx", "?ero.fbx", false],
      ["abc", "a*b*c", true],
      ["acb", "a*b*c", false],
      ["aXbYc", "a*b?c", true],
      ["ab", "a*?b", false],
      ["axb", "a*?b", true],
      ["mississippi", "*sip*", true],
      ["mississippi", "m*iss*ppi", true],
      ["mississippi", "m*iss*ppx", false],
      ["", "*", true],
      ["x", "", false],
    ];
    for (const [name, pattern, want] of cases) {
      expect(matchesPattern(name, pattern, "linux"), `${pattern} ~ ${name}`).toBe(want);
    }
    expect(matchesPattern("HERO.Fbx", "h*o.?BX", "darwin")).toBe(true);
    expect(matchesPattern("HERO.Fbx", "h*o.?BX", "linux")).toBe(false);
  });
  it("finishes a many-star pattern against a long name that does not match", () => {
    const name = `${"a".repeat(5000)}b`;
    expect(matchesPattern(name, `${"*a".repeat(30)}c`, "linux")).toBe(false);
    expect(matchesPattern(name, `${"*a".repeat(30)}b`, "linux")).toBe(true);
    expect(matchesPattern(name, `*${"?".repeat(5000)}*b`, "linux")).toBe(true);
  });
});

describe("checkOutcome", () => {
  const folder = "/home/alice/Exports";
  const outcome = { kind: "file" as const, folder, pattern: "*.fbx" };
  const T0 = 1_000_000;
  // The check joins with the platform's separator, so the fake's keys must too.
  const f = (name: string) => join(folder, name);

  it("passes a stable, fresh, non-empty file within the 2 s slack", async () => {
    const { fs, calls } = makeFs({
      names: ["Hero.fbx", "notes.txt"],
      entries: { [f("Hero.fbx")]: { size: 10, mtimeMs: T0 - 1500 } },
    });
    const d = deps(fs);
    expect(await checkOutcome(outcome, T0, d)).toEqual({ kind: "passed", fileName: "Hero.fbx" });
    expect(d.waits).toEqual([1500]);
    for (const c of calls) expect(["realpath", "readdir", "lstat"]).toContain(c);
  });

  it("fails on an old file, an empty file, and a link", async () => {
    for (const e of [
      { size: 10, mtimeMs: T0 - 3000 },
      { size: 0, mtimeMs: T0 + 5 },
      { size: 10, mtimeMs: T0 + 5, kind: "link" as const },
    ]) {
      const { fs } = makeFs({ names: ["Hero.fbx"], entries: { [f("Hero.fbx")]: e } });
      expect(await checkOutcome(outcome, T0, deps(fs))).toEqual({ kind: "failed" });
    }
  });

  it("does not look inside a subfolder and reads the folder once", async () => {
    const { fs, readdirArgs } = makeFs({ names: ["sub"], entries: { [f("sub")]: DIR } });
    expect(await checkOutcome(outcome, T0, deps(fs))).toEqual({ kind: "failed" });
    expect(readdirArgs).toEqual([folder]);
  });

  it("passes when the size settles by the third look", async () => {
    const { fs } = makeFs({
      names: ["Hero.fbx"],
      entries: {
        [f("Hero.fbx")]: [
          { size: 10, mtimeMs: T0 + 1 },
          { size: 20, mtimeMs: T0 + 2 },
          { size: 20, mtimeMs: T0 + 2 },
        ],
      },
    });
    const d = deps(fs);
    expect(await checkOutcome(outcome, T0, d)).toEqual({ kind: "passed", fileName: "Hero.fbx" });
    expect(d.waits).toEqual([1500, 1500]);
  });

  it("reports still-writing, never failed, for a file that keeps growing", async () => {
    const { fs } = makeFs({
      names: ["Hero.fbx"],
      entries: {
        [f("Hero.fbx")]: [10, 20, 30, 40].map((size, i) => ({ size, mtimeMs: T0 + i })),
      },
    });
    expect(await checkOutcome(outcome, T0, deps(fs))).toEqual({
      kind: "none",
      reason: "still-writing",
      fileName: "Hero.fbx",
    });
  });

  it("picks the newest of several stable matches", async () => {
    const { fs } = makeFs({
      names: ["a.fbx", "b.fbx"],
      entries: {
        [f("a.fbx")]: { size: 1, mtimeMs: T0 + 10 },
        [f("b.fbx")]: { size: 1, mtimeMs: T0 + 20 },
      },
    });
    expect(await checkOutcome(outcome, T0, deps(fs))).toEqual({
      kind: "passed",
      fileName: "b.fbx",
    });
  });

  it("gives up on a folder with more than 2,000 names", async () => {
    const names = Array.from({ length: 2001 }, (_, i) => `n${i}.fbx`);
    const { fs } = makeFs({ names });
    expect(await checkOutcome(outcome, T0, deps(fs))).toEqual({
      kind: "none",
      reason: "folder-too-big",
    });
  });

  it("says folder-excluded and folder-gone", async () => {
    const { fs } = makeFs({ names: ["Hero.fbx"] });
    expect(
      await checkOutcome(outcome, T0, deps(fs, { exclusionPolicy: STUB_POLICY(true) })),
    ).toEqual({ kind: "none", reason: "folder-excluded" });
    const gone = makeFs({ realpathError: "ENOENT" });
    expect(await checkOutcome(outcome, T0, deps(gone.fs))).toEqual({
      kind: "none",
      reason: "folder-gone",
    });
  });

  it("says folder-changed, and lists nothing, when the folder now resolves elsewhere (a link swap)", async () => {
    // The folder, or one above it, was replaced by a link since it was saved: its real path moved.
    for (const elsewhere of ["/home/alice/Other", "/data/astra/memory"]) {
      const { fs, readdirArgs, calls } = makeFs({
        names: ["Hero.fbx"],
        links: { [folder]: elsewhere },
        entries: { [join(elsewhere, "Hero.fbx")]: { size: 10, mtimeMs: T0 + 1 } },
      });
      expect(await checkOutcome(outcome, T0, deps(fs))).toEqual({
        kind: "none",
        reason: "folder-changed",
      });
      expect(readdirArgs).toEqual([]);
      expect(calls).toEqual(["realpath"]);
    }
  });

  it("says folder-own, and lists nothing, when the folder is inside her data folder at check time", async () => {
    const { fs, readdirArgs } = makeFs({
      names: ["Hero.fbx"],
      entries: { [f("Hero.fbx")]: { size: 10, mtimeMs: T0 + 1 } },
    });
    const asked: [string, string][] = [];
    const d = deps(fs, {
      insideDataDir: async (path, dataDir) => {
        asked.push([path, dataDir]);
        return true;
      },
    });
    expect(await checkOutcome(outcome, T0, d)).toEqual({ kind: "none", reason: "folder-own" });
    expect(asked).toEqual([[folder, "/data/astra"]]);
    expect(readdirArgs).toEqual([]);
  });

  it("only ever calls realpath, readdir and lstat", async () => {
    const { fs, calls } = makeFs({
      names: ["Hero.fbx"],
      entries: { [f("Hero.fbx")]: { size: 10, mtimeMs: T0 + 1 } },
    });
    await checkOutcome(outcome, T0, deps(fs));
    expect(Object.keys(fs).sort()).toEqual(["lstat", "readdir", "realpath"]);
    expect(new Set(calls)).toEqual(new Set(["realpath", "readdir", "lstat"]));
  });
});
