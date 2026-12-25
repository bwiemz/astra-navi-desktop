import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  isExcludingPathspec,
  patternOf,
  readPathspec,
  takesAll,
  takesSome,
  withoutExcludingPathspecs,
  type PathspecMagic,
} from "../src/core/permissions/reach/pathspecs.ts";

/** Which files a pathspec stands for, held against what git itself makes of it. */

const FILES = [
  "taxes/2026.txt",
  "taxes/deep/x.txt",
  "mytaxes/2026.txt",
  "Taxes2/a.txt",
  "clients/acme/taxes/2026.txt",
  "clients/acme/ok.txt",
  "app/taxes",
  "app/src/a.ts",
  "README.md",
  ".hidden/taxes/k",
  "taxes [2026]/june.txt",
  // Windows has no such name.
  ...(process.platform === "win32" ? [] : ["app/[draft]*"]),
];
const FOLDERS = [
  "taxes",
  "taxes/deep",
  "mytaxes",
  "clients",
  "clients/acme/taxes",
  ".hidden",
  "taxes [2026]",
];

const SPECS = [
  "taxes", "taxes/", "taxes/.", "app/taxes/", ":/app/taxes/", ":/taxes/", ":/taxes//", "tax", "tax*s", "t*", "ta?es", "[t]axes", "[!a]axes/*", "*axes", "*taxes*",
  "taxes*", "taxes/*", "taxes/*.txt", "taxes/**", "**/taxes/**", "**/taxes", "**/taxes/*", "*/",
  "**/", "*", "**", "*.txt", "*/*.txt", "?axes/2026.txt", "taxes?2026.txt", "clients/*",
  "clients/*/taxes", "clients/*/taxes/*", "clients/**/2026.txt", "./taxes", ".", "./*", "..",
  "../taxes", "../t*", "TAXES", "TAXES/*", "tax\\es", "", ":/", ":/t*", ":/taxes", ":(top)t*",
  ":(glob)t*", ":(glob)taxes*", ":(glob)taxes/*", ":(glob)taxes/**", ":(glob)**/taxes/**",
  ":(glob)**/2026.txt", ":(glob)clients/**/x*", ":(glob)**", ":(literal)t*", ":(literal)taxes",
  ":(icase)TAXES", ":(icase)TAXES/2026.TXT", ":(icase)T*", ":(icase,glob)T*/*", ":(top,icase)TAXES",
  // What looks like a pattern may be a name.
  "taxes [2026]", "taxes [2026]/", "taxes [2026]/june.txt", "TAXES [2026]", ":(icase)TAXES [2026]",
  ":(glob)taxes [2026]", "taxes [2026]*", "taxes [0-9]", "app/[draft]*", "[draft]*", "app/[d]*",
  // A colon is only the beginning of magic.
  ":", "::", ":taxes", "::taxes", ":../taxes", ":.", ":*.txt", ":t*", ":/:taxes", ":/:", ":$x", ":+",
  ":-taxes", ":@taxes", ":_", ":,taxes",
]; // prettier-ignore

let top = "";
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

beforeAll(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "astra-specs-")));
  for (const file of FILES) {
    mkdirSync(join(top, file, ".."), { recursive: true });
    writeFileSync(join(top, file), "x\n");
  }
  git(top, "init", "-q");
  git(top, "add", "-A");
});

afterAll(() => {
  rmSync(top, { recursive: true, force: true });
});

/** The files git leaves of all there are; null for what it makes nothing of. */
function filesFor(cwd: string, magic: readonly PathspecMagic[], specs: string[]): string[] | null {
  const flags = magic.map((word) => `--${word}-pathspecs`);
  try {
    const said = git(cwd, ...flags, "ls-files", "-z", "--full-name", "--", ...specs);
    return said.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

describe("a pathspec", () => {
  it.each([
    ["at the top", "", []],
    ["in a folder", "app", []],
    ["with --glob-pathspecs", "", ["glob"]],
    ["with --noglob-pathspecs", "", ["noglob"]],
    ["with --icase-pathspecs", "", ["icase"]],
    ["with --literal-pathspecs", "", ["literal"]],
  ] as const)("stands for the files git shows for it, %s", (_how, folder, magic) => {
    const cwd = join(top, folder);
    let compared = 0;
    for (const spec of SPECS) {
      const files = filesFor(cwd, magic, [spec]);
      const pattern = patternOf(readPathspec(spec, new Set(magic)), cwd, top);
      if (files === null || pattern === null) continue;
      compared += 1;
      const taken = FILES.filter((file) => takesSome(pattern, file, false) === "yes");
      expect(taken.sort(), spec).toEqual(files.sort());
      for (const dir of FOLDERS) {
        const inside = FILES.filter((file) => file.startsWith(`${dir}/`));
        const shown = inside.filter((file) => files.includes(file));
        const some = takesSome(pattern, dir, true);
        // "All of it" and "nothing of it" hold for any file there may be; these must agree.
        if (takesAll(pattern, dir, true)) expect(shown, `${spec} ${dir}`).toEqual(inside);
        if (some === "no") expect(shown, `${spec} ${dir}`).toEqual([]);
        if (shown.length > 0) expect(some, `${spec} ${dir}`).not.toBe("no");
      }
    }
    expect(compared).toBeGreaterThan(30);
  });

  it("leaves a folder out only when no file in it could be shown", () => {
    const covers = (spec: string, dir: string, ...magic: PathspecMagic[]): boolean => {
      const read = readPathspec(spec, new Set(magic));
      expect(read.excludes, spec).toBe(true);
      const pattern = patternOf(read, top, top);
      return pattern !== null && takesAll(pattern, dir, true);
    };
    for (const spec of [
      ":!taxes", ":^taxes", ":!taxes/", ":!taxes/*", ":!taxes/**", ":!t*", ":!*", ":!", ":!.",
      ":(exclude)taxes", ":(exclude,icase)TAXES", ":(exclude,glob)taxes/**", ":!:(top)", ":/!taxes",
      ":(exclude,glob)**", ":(top,exclude)taxes",
    ]) {
      expect(covers(spec, "taxes"), spec).toBe(spec !== ":!:(top)");
    } // prettier-ignore
    for (const spec of [
      ":!tax", ":!tax*s", ":!*axes", ":!ta?es", ":!ta[x]es", ":!*/", ":!**/taxes", ":!taxes/*.txt",
      ":!TAXES", ":!taxes/2026.txt", ":(exclude,glob)t*", ":(exclude,glob)*", ":(exclude,glob)taxes/*",
      ":(exclude,literal)t*", ":(top,exclude)taxes//", ":(exclude,attr:binary)taxes", ":(exclude,attr:binary)", ":(exclude,new)taxes",
    ]) {
      expect(covers(spec, "taxes"), spec).toBe(false);
    } // prettier-ignore
    expect(covers(":!**/taxes/**", "clients/acme/taxes")).toBe(true);
    expect(covers(":!clients", "clients/acme/taxes")).toBe(true);
    expect(covers(":!clients/*/taxes/*", "clients/acme/taxes")).toBe(true);
    expect(covers(":(glob,exclude)clients/*", "clients/acme/taxes")).toBe(false);
    expect(covers(":!t*", "taxes", "glob")).toBe(false);
    // A name with a slash at its end is that of a folder, and leaves a file of that name in.
    const slashed = patternOf(readPathspec(":!docs/diary.md/"), top, top);
    expect(slashed && takesSome(slashed, "docs/diary.md", false)).toBe("no");
    expect(covers(":!TAXES", "taxes", "icase")).toBe(true);
    // Told to take it word for word, git looks for a file of that name.
    expect(readPathspec(":!taxes", new Set(["literal"])).excludes).toBe(false);
  });

  it("is not worked out for ever", () => {
    const pattern = patternOf(readPathspec("*a".repeat(200) + "b"), top, top);
    const began = performance.now();
    expect(pattern && takesSome(pattern, "a".repeat(5_000), false)).toBe("no");
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

describe("a word that says what git is to leave out", () => {
  it("is told by its magic", () => {
    for (const word of [
      ":!a",
      ":^a",
      ":/!a",
      ":(exclude)a",
      ":(top,exclude)a",
      ":(exclude,glob)a",
    ]) {
      expect(isExcludingPathspec(word), word).toBe(true);
    }
    for (const word of [
      "a",
      "!a",
      ":a",
      ":/a",
      ":(top)a",
      ":(icase)exclude",
      "a:!b",
      ":(glob)!a",
    ]) {
      expect(isExcludingPathspec(word), word).toBe(false);
    }
  });

  it("is taken out of a line, and nothing else is", () => {
    expect(withoutExcludingPathspecs("git diff -- . ':!clients/taxes' :^docs && cat a")).toBe(
      "git diff -- .   && cat a",
    );
    // Without git it is the name of a file.
    expect(withoutExcludingPathspecs("cat ':!a/../taxes'")).toBe("cat ':!a/../taxes'");
    const other = `git diff 'taxes/2026.txt' ":(top)taxes" x:!y; echo ':)'`;
    expect(withoutExcludingPathspecs(other)).toBe(other);
  });
});
