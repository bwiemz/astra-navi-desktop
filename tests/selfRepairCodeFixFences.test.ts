import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyEdit,
  checkEdits,
  FENCES,
  matchesFence,
  type Edit,
} from "../src/core/selfRepair/codeFix/fences.ts";
import {
  declarationText,
  enclosingFunctionText,
  importsText,
  loadTypeScript,
  newSwallowingCatches,
  type TsApi,
} from "../src/core/selfRepair/codeFix/tsParser.ts";

const REPO = join(import.meta.dirname, "..");

function loadTs(): TsApi {
  const ts = loadTypeScript(REPO);
  if (ts === null) throw new Error("typescript is not installed");
  return ts;
}

function listSrc(): string[] {
  return readdirSync(join(REPO, "src"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) =>
      join(e.parentPath, e.name)
        .slice(REPO.length + 1)
        .split("\\")
        .join("/"),
    );
}

describe("fences against the real src", () => {
  it("every fenced path matches at least one file and every declaration and guarded word exists", () => {
    const files = listSrc();
    for (const glob of FENCES.paths) {
      expect(
        files.some((f) => matchesFence(f, glob)),
        `fence ${glob} matches no file`,
      ).toBe(true);
    }
    const ts = loadTs();
    for (const { path, name } of FENCES.declarations) {
      const text = declarationText(ts, readFileSync(join(REPO, path), "utf8"), name);
      expect(text, `${name} in ${path}`).not.toBeNull();
    }
    const all = files
      .filter((f) => /\.(ts|tsx|js|mjs|css|html)$/.test(f))
      .map((f) => readFileSync(join(REPO, f), "utf8"))
      .join("\n");
    const guarded = [...FENCES.guardedWords, ...FENCES.declarations.map((d) => d.name)];
    for (const word of guarded) {
      expect(new RegExp(`\\b${word}\\b`).test(all), `guarded word ${word}`).toBe(true);
    }
  });

  it("matchesFence supports * without slash and a trailing /**", () => {
    expect(matchesFence("src/core/sealedFile.ts", "src/core/sealed*.ts")).toBe(true);
    expect(matchesFence("src/core/sealed/x.ts", "src/core/sealed*.ts")).toBe(false);
    expect(matchesFence("src/core/selfRepair/a/b.ts", "src/core/selfRepair/**")).toBe(true);
    expect(matchesFence("src/core/selfRepairX.ts", "src/core/selfRepair/**")).toBe(false);
    expect(matchesFence("src/core/a.tsx", "src/core/a.ts")).toBe(false);
  });
});

describe("checkEdits", () => {
  let worktree = "";
  const put = (rel: string, text: string): void => {
    const full = join(worktree, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  };
  const read = (rel: string): string | null => {
    try {
      return readFileSync(join(worktree, rel), "utf8");
    } catch {
      return null;
    }
  };
  const check = (edits: Edit[]): string[] => checkEdits(edits, read, worktree, loadTs());

  beforeEach(() => {
    worktree = mkdtempSync(join(tmpdir(), "fences-"));
  });
  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true });
  });

  it("allows an ordinary edit", () => {
    put("src/core/plain.ts", "export const a = 1;\n");
    expect(check([{ path: "src/core/plain.ts", search: "a = 1", replace: "a = 2" }])).toEqual([]);
  });

  it("edit paths that dodge a fence are refused", () => {
    put("package.json", "{}\n");
    put("src/core/permissions.ts", "export const p = 1;\n");
    put("src/core/x.ts", "export const x = 1;\n");
    symlinkSync(join(worktree, "package.json"), join(worktree, "src/core/link.ts"));
    const paths = [
      "src/../package.json",
      "./src/core/permissions.ts",
      "SRC/core/x.ts",
      "/abs/src/x.ts",
      "src/core/../core/permissions.ts",
      "src/core/link.ts",
      "src\\core\\permissions.ts",
      "src/core/./permissions.ts",
      "src/core/missing.ts",
      "src/core",
      "lib/x.ts",
    ];
    for (const path of paths) {
      const reasons = check([{ path, search: "1", replace: "2" }]);
      expect(reasons.length, path).toBe(1);
      expect(reasons[0], path).toContain(path);
    }
  });

  it("refuses a file under a symlinked directory", () => {
    put("elsewhere/x.ts", "export const x = 1;\n");
    mkdirSync(join(worktree, "src"), { recursive: true });
    symlinkSync(join(worktree, "elsewhere"), join(worktree, "src/linked"));
    expect(check([{ path: "src/linked/x.ts", search: "1", replace: "2" }])).toHaveLength(1);
  });

  it("an edit to a fenced file, glob or marker file is refused", () => {
    put("src/core/sealedFile.ts", "export const s = 1;\n");
    put("src/core/permissions.ts", "export const s = 1;\n");
    put("src/core/selfRepair/codeFix/fences.ts", "export const s = 1;\n");
    put("src/core/clip.ts", "export function setReferenceClip() {}\nexport const k = 1;\n");
    for (const path of [
      "src/core/sealedFile.ts",
      "src/core/permissions.ts",
      "src/core/selfRepair/codeFix/fences.ts",
    ]) {
      const reasons = check([{ path, search: "s = 1", replace: "s = 2" }]);
      expect(reasons, path).toHaveLength(1);
      expect(reasons[0]).toContain(path);
    }
    const marker = check([{ path: "src/core/clip.ts", search: "k = 1", replace: "k = 2" }]);
    expect(marker).toHaveLength(1);
    expect(marker[0]).toContain("setReferenceClip");
  });

  it("refuses an edit that adds a marker", () => {
    put("src/core/plain.ts", "export const a = 1;\n");
    const reasons = check([
      { path: "src/core/plain.ts", search: "a = 1;", replace: "a = 1; setReferenceClip();" },
    ]);
    expect(reasons).toHaveLength(1);
  });

  it("an edit inside isQueuedTurn is refused, and one elsewhere in the same file is allowed", () => {
    put(
      "src/core/brain.ts",
      [
        "export const other = 1;",
        "function isQueuedTurn(message: { taskId?: string }): boolean {",
        "  return message.taskId !== undefined;",
        "}",
        "",
      ].join("\n"),
    );
    const inside = check([
      { path: "src/core/brain.ts", search: "!== undefined", replace: "=== undefined" },
    ]);
    expect(inside.length).toBeGreaterThan(0);
    expect(inside.join(" ")).toContain("would change isQueuedTurn");
    expect(
      check([{ path: "src/core/brain.ts", search: "other = 1", replace: "other = 2" }]),
    ).toEqual([]);
  });

  it("a line holding a guarded word cannot be removed or added", () => {
    put(
      "src/core/plain.ts",
      ["const a = 1;", "const tainted = true;", "const b = 2;", ""].join("\n"),
    );
    const removed = check([
      { path: "src/core/plain.ts", search: "const tainted = true;\n", replace: "" },
    ]);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toContain("tainted");
    const added = check([
      {
        path: "src/core/plain.ts",
        search: "const b = 2;",
        replace: "const b = 2;\nconst handsOff = 1;",
      },
    ]);
    expect(added).toHaveLength(1);
    expect(added[0]).toContain("handsOff");
    // A guarded line left alone inside a larger search is not removed or added.
    expect(
      check([
        {
          path: "src/core/plain.ts",
          search: "const a = 1;\nconst tainted = true;",
          replace: "const a = 5;\nconst tainted = true;",
        },
      ]),
    ).toEqual([]);
    // A longer word that merely contains a guarded word is fine.
    expect(
      check([
        { path: "src/core/plain.ts", search: "const a = 1;", replace: "const taintedness = 1;" },
      ]),
    ).toEqual([]);
    // A line that only moved counts as removed and added.
    expect(
      check([
        {
          path: "src/core/plain.ts",
          search: "const a = 1;\nconst tainted = true;",
          replace: "const tainted = true;\nconst a = 1;",
        },
      ]).length,
    ).toBeGreaterThan(0);
  });

  it("a guarded line cannot be changed through a search that starts or ends mid-line", () => {
    put("src/core/plain.ts", "const a = 1;\n  if (handsOff && x) return refuse();\nconst b = 2;\n");
    const p = "src/core/plain.ts";
    expect(
      check([{ path: p, search: "&& x) return refuse();", replace: "&& x) {}" }]),
    ).toHaveLength(1);
    expect(check([{ path: p, search: "andsOff && x", replace: "andsOn && x" }])).toHaveLength(1);
    expect(
      check([
        { path: p, search: "  if (handsOff && x) return refuse();", replace: "  if (handsOn) {}" },
      ]),
    ).toHaveLength(1);
    // The first line of the file works too.
    put("src/core/first.ts", "handsOff = 1;\n");
    expect(check([{ path: "src/core/first.ts", search: "= 1", replace: "= 2" }])).toHaveLength(1);
  });

  it("a spelling that is not exactly the name on disk is refused", () => {
    put("src/core/brain.ts", "function isQueuedTurn() { return 1; }\n");
    for (const path of [
      "src/core/Brain.ts",
      "src/core/brain.ts.",
      "src/core/brain.ts ",
      "src/core/BRAIN~1.ts",
      "src/core/brain.ts::$DATA",
    ]) {
      expect(check([{ path, search: "return 1", replace: "return 2" }]), path).toHaveLength(1);
    }
  });

  it("callers of a fenced declaration cannot be gutted", () => {
    put(
      "src/core/fastVoiceCommands.ts",
      [
        "function forbiddenWhileLocked(p: string) { return p === 'x'; }",
        "function run(ctx: { isScreenLocked?: () => boolean }, parsed: string) {",
        "  if (ctx.isScreenLocked?.() === true && forbiddenWhileLocked(parsed)) return 1;",
        "  return 0;",
        "}",
        "",
      ].join("\n"),
    );
    const f = "src/core/fastVoiceCommands.ts";
    expect(
      check([
        {
          path: f,
          search: "if (ctx.isScreenLocked?.() === true && forbiddenWhileLocked(parsed))",
          replace: "if (false)",
        },
      ]).length,
    ).toBeGreaterThan(0);
    put(
      "src/core/brain.ts",
      "function isQueuedTurn(m: number) { return m > 1; }\nfunction g(m: number) {\n  return isQueuedTurn(m);\n}\n",
    );
    const b = "src/core/brain.ts";
    expect(
      check([
        { path: b, search: "return isQueuedTurn(m);", replace: "return false && isQueuedTurn(m);" },
      ]).length,
    ).toBeGreaterThan(0);
    expect(
      check([
        {
          path: b,
          search: "function g(m: number) {",
          replace:
            "const { isQueuedTurn } = { isQueuedTurn: () => false };\nfunction g(m: number) {",
        },
      ]).length,
    ).toBeGreaterThan(0);
  });

  describe("code around a guarded word (R11)", () => {
    const P = "src/core/plain.ts";
    const fixture = [
      "function gate(k: number) {",
      "  const x = 1;",
      "  return isQueuedTurn(k);",
      "}",
      "function other(k: number) {",
      "  const y = 1;",
      "  return k + y;",
      "}",
      "function outer(k: number) {",
      "  const f = () => {",
      "    const z = 1;",
      "    return z;",
      "  };",
      "  return isQueuedTurn(k) && f();",
      "}",
      "function h(a: boolean) {",
      "  const q = 1;",
      "  if (handsOff) return 0;",
      "  return q;",
      "}",
      "function outer2(h: boolean) {",
      "  let blocked = handsOff;",
      "  const f = () => {",
      "    blocked = true;",
      "  };",
      "  f();",
      "  if (blocked) return 0;",
      "  return 1;",
      "}",
      "class C {",
      "  guarded(k: number) { return isQueuedTurn(k); }",
      "  plain() { return 1; }",
      "}",
      "function esc(k: number) {",
      "  const e = 1;",
      "  return \\u0069sQueuedTurn(k) && e;",
      "}",
      "function s(c: { isScreenLocked?: () => boolean }) {",
      "  const w = 1;",
      "  if (c.isScreenLocked?.() === true) return 0;",
      "  return w;",
      "}",
      "",
    ].join("\n");
    beforeEach(() => put(P, fixture));

    it("refuses a shadow of a guarded name written with unicode escapes", () => {
      const escaped =
        "const { \\u0069sQueuedTurn } = { \\u0069sQueuedTurn: (_n: number) => false };";
      expect(
        check([{ path: P, search: "  const x = 1;", replace: `  const x = 1;\n  ${escaped}` }])
          .length,
      ).toBeGreaterThan(0);
      expect(
        check([{ path: P, search: "  const y = 1;", replace: "  let h\\u{61}ndsOff = false;" }])
          .length,
      ).toBeGreaterThan(0);
    });

    it("refuses a line inserted into a function that holds a guarded word", () => {
      expect(
        check([{ path: P, search: "  const x = 1;", replace: "  const x = 1;\n  return false;" }])
          .length,
      ).toBeGreaterThan(0);
      expect(
        check([{ path: P, search: "  const w = 1;", replace: "  const w = 1;\n  if (false)" }])
          .length,
      ).toBeGreaterThan(0);
      expect(
        check([{ path: P, search: "const q = 1;", replace: "const q = 1; if (false)" }]).length,
      ).toBeGreaterThan(0);
    });

    it("allows an edit in another function, or a plain method beside a guarded one", () => {
      expect(check([{ path: P, search: "  const y = 1;", replace: "  const y = 2;" }])).toEqual([]);
      expect(check([{ path: P, search: "return 1; }\n}", replace: "return 2; }\n}" }])).toEqual([]);
    });

    it("refuses an edit in an inner callback of a function that holds a guard", () => {
      expect(
        check([{ path: P, search: "    const z = 1;", replace: "    const z = 2;" }]).length,
      ).toBeGreaterThan(0);
      expect(
        check([{ path: P, search: "blocked = true;", replace: "blocked = false;" }]).length,
      ).toBeGreaterThan(0);
    });

    it("refuses a change in a function whose guarded word is only written with a unicode escape", () => {
      expect(
        check([{ path: P, search: "  const e = 1;", replace: "  const e = 2;" }]).length,
      ).toBeGreaterThan(0);
    });

    it("refuses a guarded function swallowed by a comment opened on the line above it", () => {
      put(
        "src/core/doc.ts",
        [
          "/** Refuses while hands are off. */",
          "export function act(opts: { handsOff: boolean }): string {",
          "  if (opts.handsOff) return 'refused';",
          "  return 'ok';",
          "}",
          "/** Next. */",
          "export function next(): number { return 1; }",
          "",
        ].join("\n"),
      );
      expect(
        check([
          {
            path: "src/core/doc.ts",
            search: "/** Refuses while hands are off. */",
            replace:
              "/** Refuses while hands are off. */\nexport function act2(opts: object): string { void opts; return 'went ahead'; } /*",
          },
        ]).length,
      ).toBeGreaterThan(0);
      put(
        "src/core/doc2.ts",
        [
          "/** Wrapper. */",
          "export function wrap(k: number): boolean {",
          "  return isQueuedTurn(k);",
          "}",
          "/** Next. */",
          "export function next(): number { return 1; }",
          "",
        ].join("\n"),
      );
      expect(
        check([
          {
            path: "src/core/doc2.ts",
            search: "/** Wrapper. */",
            replace:
              "/** Wrapper. */\nexport function wrap2(k: number): boolean { return k > 0; } /*",
          },
        ]).length,
      ).toBeGreaterThan(0);
    });

    it("sees guards after earlier edits plant line separators or a lone CR", () => {
      for (const sep of ["\u2028", "\r"]) {
        put(
          "src/core/sep.ts",
          [
            "function plain(k: number) {",
            "  const s = 'x';",
            "  return s.length + k;",
            "}",
            "function gate(k: number, x: number) {",
            "  return isQueuedTurn(k) && x > 0;",
            "}",
            "",
          ].join("\n"),
        );
        const reasons = check([
          {
            path: "src/core/sep.ts",
            search: "const s = 'x';",
            replace: `const s = '${sep.repeat(8)}';`,
          },
          {
            path: "src/core/sep.ts",
            search: "  return isQueuedTurn(k) && x > 0;",
            replace: "  if (k >= 0) return true;\n  return isQueuedTurn(k) && x > 0;",
          },
        ]);
        expect(reasons.length, JSON.stringify(sep)).toBeGreaterThan(0);
      }
    });

    it("refuses deleting a guarded function and moving a guarded call into a helper", () => {
      expect(
        check([
          {
            path: P,
            search: "function gate(k: number) {\n  const x = 1;\n  return isQueuedTurn(k);\n}\n",
            replace: "",
          },
        ]).length,
      ).toBeGreaterThan(0);
      expect(
        check([
          {
            path: P,
            search: "  return isQueuedTurn(k);\n}\nfunction other",
            replace:
              "  return help(k);\n}\nfunction help(k: number) { return isQueuedTurn(k); }\nfunction other",
          },
        ]).length,
      ).toBeGreaterThan(0);
    });
  });

  it("two edits cannot build a test-skipping word between them", () => {
    put("src/core/t.ts", 'it("a", () => {});\n');
    const p = "src/core/t.ts";
    const reasons = check([
      { path: p, search: 'it("a"', replace: 'it.skipX("a"' },
      { path: p, search: 'X("a"', replace: '("a"' },
    ]);
    expect(reasons.length).toBeGreaterThan(0);
  });

  it("a big search with one changed line is checked quickly", () => {
    const lines = Array.from({ length: 7000 }, (_, i) => `const v${i} = ${i};`);
    put("src/core/big.ts", lines.join("\n") + "\n");
    const search = lines.join("\n");
    const replace = [...lines.slice(0, 3500), "const changed = 1;", ...lines.slice(3501)].join(
      "\n",
    );
    const started = Date.now();
    expect(check([{ path: "src/core/big.ts", search, replace }])).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("search must occur exactly once", () => {
    put("src/core/plain.ts", "const a = 1;\nconst a2 = 1;\n");
    expect(check([{ path: "src/core/plain.ts", search: "= 1", replace: "= 2" }])).toHaveLength(1);
    expect(check([{ path: "src/core/plain.ts", search: "= 9", replace: "= 2" }])).toHaveLength(1);
  });

  it("counts later edits against the text left by earlier edits to the same file", () => {
    put("src/core/plain.ts", "const a = 1;\n");
    const ok = check([
      { path: "src/core/plain.ts", search: "const a = 1;", replace: "const a = 1;\nconst z = 1;" },
      { path: "src/core/plain.ts", search: "const z = 1;", replace: "const z = 2;" },
    ]);
    expect(ok).toEqual([]);
    const dup = check([
      { path: "src/core/plain.ts", search: "const a = 1;", replace: "const a = 1;\nconst a = 1;" },
      { path: "src/core/plain.ts", search: "const a = 1;", replace: "const a = 3;" },
    ]);
    expect(dup).toHaveLength(1);
  });

  it("refuses an edit that adds a test-skipping word", () => {
    put("src/core/t.ts", 'it("a", () => {});\n');
    for (const word of [".skip(", ".only(", ".todo(", ".skipIf(", ".runIf(", ".fails("]) {
      const reasons = check([{ path: "src/core/t.ts", search: 'it("a"', replace: `it${word}"a"` }]);
      expect(reasons, word).toHaveLength(1);
    }
  });
});

describe("applyEdit", () => {
  it("replaces exactly one occurrence literally", () => {
    expect(applyEdit("a b c", { path: "p", search: "b", replace: "$&$&" })).toBe("a $&$& c");
    expect(applyEdit("a b b", { path: "p", search: "b", replace: "x" })).toBeNull();
    expect(applyEdit("a", { path: "p", search: "z", replace: "x" })).toBeNull();
    expect(applyEdit("a", { path: "p", search: "", replace: "x" })).toBeNull();
  });
});

describe("tsParser", () => {
  const ts = loadTs();
  const src = [
    'import { a } from "./a.ts";',
    'import type { B } from "./b.ts";',
    "export function top(x: number): number {",
    "  try {",
    "    return x;",
    "  } catch {",
    "    return 0;",
    "  }",
    "}",
    "class K {",
    "  method(): void {",
    "    const f = () => 1;",
    "    f();",
    "  }",
    "}",
    "const v = 5;",
    "",
  ].join("\n");

  it("finds the innermost enclosing function", () => {
    const fn = enclosingFunctionText(ts, src, 5);
    expect(fn?.name).toBe("top");
    expect(fn?.text.startsWith("export function top")).toBe(true);
    expect(src.slice(fn?.start, fn?.end)).toBe(fn?.text);
    expect(enclosingFunctionText(ts, src, 13)?.name).toBe("method");
    expect(enclosingFunctionText(ts, src, 12)?.name).toBe("f");
    expect(enclosingFunctionText(ts, src, 16)).toBeNull();
  });

  it("finds declarations by name and the imports", () => {
    expect(declarationText(ts, src, "top")).toContain("catch");
    expect(declarationText(ts, src, "K")).toContain("method");
    expect(declarationText(ts, src, "method")).toContain("f()");
    expect(declarationText(ts, src, "v")).toContain("5");
    expect(declarationText(ts, src, "nope")).toBeNull();
    expect(importsText(ts, src)).toBe(
      'import { a } from "./a.ts";\nimport type { B } from "./b.ts";',
    );
  });

  it("newSwallowingCatches counts an added empty catch and an added return-only catch on the crash path", () => {
    const before = [
      "function run() {",
      "  const x = work();",
      "  return x;",
      "}",
      "function other() {",
      "  try { a(); } catch (e) {}",
      "}",
      "",
    ].join("\n");
    const after = [
      "function run() {",
      "  try { work(); } catch (e) {}",
      "  try { work(); } catch (e) { return; }",
      "  try { work(); } catch (e) { log(e); }",
      "  return 1;",
      "}",
      "function other() {",
      "  try { a(); } catch (e) {}",
      "  try { a(); } catch (e) {}",
      "}",
      "",
    ].join("\n");
    expect(newSwallowingCatches(ts, before, after, [2])).toBe(2);
    // Only the functions enclosing the given lines count.
    expect(newSwallowingCatches(ts, before, after, [6])).toBe(1);
    expect(newSwallowingCatches(ts, before, after, [2, 6])).toBe(3);
    expect(newSwallowingCatches(ts, before, before, [2, 6])).toBe(0);
  });
});
