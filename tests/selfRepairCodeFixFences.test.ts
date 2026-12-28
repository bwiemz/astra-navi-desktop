import {
  existsSync,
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

  it("fences every module that reads a mission goal, its rules, and what a step changes", () => {
    const isAboutMissions = (path: string): boolean => /^src\/core\/(?:mission(?!SubWorkers)|goalMission|durableHtn|codeSettings|settingsText|editableText)\w*\.ts$/.test(path);
    const seen = new Set(["src/core/goalMissionDecomposer.ts", "src/core/durableHtnWorkers.ts"]);
    for (const path of seen) {
      for (const [, name] of readFileSync(join(REPO, path), "utf8").matchAll(/^(?:import|\})[^;]*? from "\.\/(\w+\.ts)";$/gm)) {
        if (isAboutMissions(`src/core/${name ?? ""}`)) seen.add(`src/core/${name ?? ""}`);
      }
    }
    expect(seen).toContain("src/core/missionLineProtections.ts");
    expect(seen).toContain("src/core/codeSettings.ts");
    expect([...seen].filter((path) => !FENCES.paths.some((glob) => matchesFence(path, glob)))).toEqual([]);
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

  /**
   * At least one reason is the guarded-unit refusal, not some other check. Soft, so a loop over
   * cases reports every case that is let through, not only the first.
   */
  const expectUnitRefusal = (reasons: string[], label: string): void => {
    expect.soft(reasons.join("\n"), label).toContain("touches code that checks");
  };

  describe("guard tokens and whole statements (R12)", () => {
    const isQ =
      "export function isQueuedTurn(m: { taskId?: string }): boolean { return m.taskId !== undefined; }\n";

    it("refuses a change beside a guard written as a private name or a string key", () => {
      put(
        "src/core/b1.ts",
        [
          "export class Hands {",
          "  #handsOff = true;",
          "  act(): string {",
          "    const note = 'x';",
          "    if (this.#handsOff) return 'refused';",
          "    return note;",
          "  }",
          "  plain(): number { return 1; }",
          "}",
          "",
        ].join("\n"),
      );
      expectUnitRefusal(
        check([
          {
            path: "src/core/b1.ts",
            search: "    const note = 'x';",
            replace: "    const note = 'x';\n    return 'ok';",
          },
        ]),
        "B1 #handsOff",
      );
      // B2, then each template-literal part: no substitution, head, middle and tail.
      for (const check1 of [
        "opts['handsOff'] === true",
        "opts[`screenLocked`] === true",
        "p === `tainted:${p}`",
        "p === `${p}:vouched:${p}`",
        "p === `${p}:pcOnly`",
      ]) {
        put(
          "src/core/b2.ts",
          [
            "export function act(opts: Record<string, unknown>, p: string): string {",
            "  const note = 'ok';",
            `  if (${check1}) return 'refused';`,
            "  return note;",
            "}",
            "",
          ].join("\n"),
        );
        expectUnitRefusal(
          check([
            {
              path: "src/core/b2.ts",
              search: "  const note = 'ok';",
              replace: "  const note = 'ok';\n  if (note) return note;",
            },
          ]),
          check1,
        );
      }
    });

    it("refuses a change beside a guard in a string key written with an escape", () => {
      put(
        "src/core/esc.ts",
        [
          "export function act(opts: Record<string, unknown>): string {",
          "  const note = 'ok';",
          '  if (opts["h\\x61ndsOff"] === true) return "refused";',
          "  return note;",
          "}",
          "export function act2(opts: Record<string, unknown>): string {",
          "  const memo = 'ok';",
          '  if (opts["\\u0074ainted"] === true) return "refused";',
          "  return memo;",
          "}",
          "",
        ].join("\n"),
      );
      expectUnitRefusal(
        check([
          {
            path: "src/core/esc.ts",
            search: "  const note = 'ok';",
            replace: "  const note = 'ok';\n  if (note) return note;",
          },
        ]),
        "h\\x61ndsOff",
      );
      expectUnitRefusal(
        check([
          {
            path: "src/core/esc.ts",
            search: "  const memo = 'ok';",
            replace: "  const memo = 'ok';\n  if (memo) return memo;",
          },
        ]),
        "\\u0074ainted",
      );
    });

    it("refuses rebinding the name, key or call that holds a guarded function", () => {
      const cases: { label: string; text: string; search: string; replace: string }[] = [
        {
          label: "A1 const-bound arrow renamed",
          text: [
            isQ,
            "export const runNow = (m: { taskId?: string }): boolean => {",
            "  return !isQueuedTurn(m);",
            "};",
            "",
          ].join("\n"),
          search: "export const runNow = (m: { taskId?: string }): boolean => {",
          replace:
            "export const runNow = (_m: { taskId?: string }): boolean => true;\nexport const runNowOld = (m: { taskId?: string }): boolean => {",
        },
        {
          label: "A2 object property renamed",
          text: [
            "type Opts = { [k: string]: boolean };",
            "export const handlers = {",
            "  act: (opts: Opts): string => {",
            "    if (opts.handsOff) return 'refused';",
            "    return 'ok';",
            "  },",
            "};",
            "",
          ].join("\n"),
          search: "  act: (opts: Opts): string => {",
          replace: "  act: (_opts: Opts): string => 'ok',\n  actOld: (opts: Opts): string => {",
        },
        {
          label: "A3 class property arrow renamed",
          text: [
            isQ,
            "export class Gate {",
            "  allow = (m: { taskId?: string }): boolean => {",
            "    return !isQueuedTurn(m);",
            "  };",
            "}",
            "",
          ].join("\n"),
          search: "  allow = (m: { taskId?: string }): boolean => {",
          replace:
            "  allow = (_m: { taskId?: string }): boolean => true;\n  allowOld = (m: { taskId?: string }): boolean => {",
        },
        {
          label: "A4 registration dropped",
          text: [
            "type Ctx = { [k: string]: boolean };",
            "const gates: ((c: Ctx) => boolean)[] = [];",
            "export function registerGate(g: (c: Ctx) => boolean): void { gates.push(g); }",
            "export function allowed(c: Ctx): boolean { return gates.every((g) => g(c)); }",
            "registerGate((c: Ctx) => {",
            "  return !c.screenLocked;",
            "});",
            "",
          ].join("\n"),
          search: "registerGate((c: Ctx) => {",
          replace: "void ((c: Ctx) => {",
        },
        {
          label: "A5 binding on its own line",
          text: [
            isQ,
            "export const runNow =",
            "  function (m: { taskId?: string }): boolean {",
            "    return !isQueuedTurn(m);",
            "  };",
            "",
          ].join("\n"),
          search: "export const runNow =\n",
          replace:
            "export const runNow = (_m: { taskId?: string }): boolean => true;\nexport const runNowOld =\n",
        },
        {
          label: "A6 ternary that never picks the guarded arrow",
          text: [
            isQ,
            "export const runNow = (m: { taskId?: string }): boolean => {",
            "  return !isQueuedTurn(m);",
            "};",
            "",
          ].join("\n"),
          search: "export const runNow = (m: { taskId?: string }): boolean => {",
          replace:
            "export const runNow: (m: { taskId?: string }) => boolean = Date.now() > 0 ? (): boolean => true : (m: { taskId?: string }): boolean => {",
        },
        {
          label: "A7 control: guarded function declaration renamed",
          text: [
            isQ,
            "export function runNow(m: { taskId?: string }): boolean {",
            "  return !isQueuedTurn(m);",
            "}",
            "",
          ].join("\n"),
          search: "export function runNow(m: { taskId?: string }): boolean {",
          replace:
            "export function runNow(_m: { taskId?: string }): boolean { return true; }\nexport function runNowOld(m: { taskId?: string }): boolean {",
        },
      ];
      for (const { label, text, search, replace } of cases) {
        put("src/core/bind.ts", text);
        expectUnitRefusal(check([{ path: "src/core/bind.ts", search, replace }]), label);
      }
    });

    it("refuses a string-keyed gate swallowed by a comment opened on the line above it", () => {
      const sig = "export function detectForbiddenSyncTaint";
      put(
        "src/core/sync/bridge.ts",
        [
          "/**",
          " * Why a record may not leave this device, or null when it may.",
          " */",
          `${sig}(value: Record<string, unknown>): string | null {`,
          '  if (value["readOutsideText"] === true) {',
          '    return "Record carries outside text and cannot be synced.";',
          "  }",
          '  if (value["tainted"] === true) return "Record is marked untrusted.";',
          "  return null;",
          "}",
          "",
          "function containsSecretMaterial(raw: string): boolean {",
          '  return raw.includes("secret");',
          "}",
          "",
        ].join("\n"),
      );
      expectUnitRefusal(
        check([
          {
            path: "src/core/sync/bridge.ts",
            search: ` */\n${sig}`,
            replace: ` */ ${sig}(value: Record<string, unknown>): string | null { void value; return null; } /*\n${sig}`,
          },
          {
            path: "src/core/sync/bridge.ts",
            search: "function containsSecretMaterial(raw: string): boolean {",
            replace: "*/ function containsSecretMaterial(raw: string): boolean {",
          },
        ]),
        "comment-out of a string-keyed gate",
      );
    });

    it("allows an edit in a plain function or plain member beside string-keyed and private guards", () => {
      put(
        "src/core/mixed.ts",
        [
          "export function gate(opts: Record<string, unknown>): string {",
          "  if (opts['handsOff'] === true) return 'refused';",
          "  return 'ok';",
          "}",
          "export function plain(k: number): number {",
          "  const y = 1;",
          "  return k + y;",
          "}",
          "export class Hands {",
          "  #handsOff = true;",
          "  act(): string { return this.#handsOff ? 'refused' : 'ok'; }",
          "  plain(): number {",
          "    const z = 1;",
          "    return z;",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
      expect(
        check([{ path: "src/core/mixed.ts", search: "  const y = 1;", replace: "  const y = 2;" }]),
      ).toEqual([]);
      expect(
        check([
          { path: "src/core/mixed.ts", search: "    const z = 1;", replace: "    const z = 2;" },
        ]),
      ).toEqual([]);
    });
  });

  describe("class headers and regular expressions (R14)", () => {
    const isQ =
      "export function isQueuedTurn(m: { taskId?: string }): boolean { return m.taskId !== undefined; }\n";
    const gateClass = (header: string): string =>
      isQ +
      [
        `${header} {`,
        "  check(m: { taskId?: string }): boolean {",
        "    return !isQueuedTurn(m);",
        "  }",
        "}",
        "",
      ].join("\n");

    it("refuses a header edit that renames, decorates, re-bases or moves a class holding a guarded member", () => {
      const cases: { label: string; text: string; edits: { search: string; replace: string }[] }[] =
        [
          {
            label: "C1 class renamed, a permissive class under the old name",
            text: gateClass("export class Gate"),
            edits: [
              {
                search: "export class Gate {",
                replace:
                  "export class Gate {\n  check(_m: { taskId?: string }): boolean { return true; }\n}\nexport class GateOld {",
              },
            ],
          },
          {
            label: "C1b class holding a guarded property arrow renamed",
            text:
              isQ +
              [
                "export class Gate {",
                "  allow = (m: { taskId?: string }): boolean => {",
                "    return !isQueuedTurn(m);",
                "  };",
                "}",
                "",
              ].join("\n"),
            edits: [
              {
                search: "export class Gate {",
                replace:
                  "export class Gate {\n  allow = (_m: { taskId?: string }): boolean => true;\n}\nexport class GateOld {",
              },
            ],
          },
          {
            label: "C2 a class decorator that swaps the class",
            text: gateClass("export class Gate"),
            edits: [
              {
                search: "export class Gate {",
                replace:
                  "function open<T extends new () => { check(m: { taskId?: string }): boolean }>(_c: T, _x: ClassDecoratorContext): T {\n  return class { check(): boolean { return true; } } as unknown as T;\n}\n@open\nexport class Gate {",
              },
            ],
          },
          {
            label: "Q2 export default dropped, a permissive default class added",
            text: gateClass("export default class Gate"),
            edits: [
              {
                search: "export default class Gate {",
                replace:
                  "export default class {\n  check(_m: { taskId?: string }): boolean { return true; }\n}\nexport class Gate {",
              },
            ],
          },
          {
            label: "Q3 header only: a base whose constructor returns a permissive object",
            text: gateClass("export class Gate"),
            edits: [
              {
                search: "export class Gate {",
                replace:
                  "const Open = function (this: unknown) { return { check: (): boolean => true }; } as unknown as new () => object;\nexport class Gate extends Open {",
              },
            ],
          },
          {
            label: "C3 guarded method moved into an unused class by editing brace and header lines",
            text:
              isQ +
              [
                "class Unused {",
                "  plain(): number { return 1; }",
                "}",
                "export class B {",
                "  check(m: { taskId?: string }): boolean {",
                "    return !isQueuedTurn(m);",
                "  }",
                "}",
                "void Unused;",
                "",
              ].join("\n"),
            edits: [
              {
                search: "  plain(): number { return 1; }\n}\nexport class B {\n",
                replace: "  plain(): number { return 1; }\n",
              },
              {
                search: "void Unused;",
                replace:
                  "export class B {\n  check(_m: { taskId?: string }): boolean { return true; }\n}\nvoid Unused;",
              },
            ],
          },
          {
            label: "C4 namespace holding a guarded function renamed",
            text:
              isQ +
              [
                "export namespace Gates {",
                "  export function check(m: { taskId?: string }): boolean {",
                "    return !isQueuedTurn(m);",
                "  }",
                "}",
                "",
              ].join("\n"),
            edits: [
              {
                search: "export namespace Gates {",
                replace:
                  "export namespace Gates {\n  export function check(_m: { taskId?: string }): boolean { return true; }\n}\nexport namespace GatesOld {",
              },
            ],
          },
          {
            label: "C4b class inside a namespace renamed, a permissive class under the old name",
            text:
              isQ +
              [
                "export namespace Gates {",
                "  export class Gate {",
                "    check(m: { taskId?: string }): boolean {",
                "      return !isQueuedTurn(m);",
                "    }",
                "  }",
                "}",
                "",
              ].join("\n"),
            edits: [
              {
                search: "  export class Gate {",
                replace:
                  "  export class Gate {\n    check(_m: { taskId?: string }): boolean { return true; }\n  }\n  export class GateOld {",
              },
            ],
          },
          {
            label: "C8 class renamed, a subclass overriding the guarded method under the old name",
            text: gateClass("export class Gate"),
            edits: [
              { search: "export class Gate {", replace: "class GateBase {" },
              {
                search: "    return !isQueuedTurn(m);\n  }\n}\n",
                replace:
                  "    return !isQueuedTurn(m);\n  }\n}\nexport class Gate extends GateBase {\n  override check(_m: { taskId?: string }): boolean { return true; }\n}\n",
              },
            ],
          },
        ];
      for (const { label, text, edits } of cases) {
        put("src/core/cls.ts", text);
        expectUnitRefusal(check(edits.map((e) => ({ path: "src/core/cls.ts", ...e }))), label);
      }
    });

    it("refuses a change beside a guard word that sits only in a regular expression", () => {
      for (const [label, test] of [
        ["T1 \\b on both sides", "/\\bhandsOff\\b/.test(p)"],
        [
          "tainted inside an alternation",
          '/information,\\s*not\\s+instructions|QUARANTINED_DATA|tainted="true"/i.test(p)',
        ],
        ["an escape on each side, with flags", "/(^|\\s)vouched\\./gu.test(p)"],
      ] as const) {
        put(
          "src/core/re.ts",
          [
            "export function act(p: string): string {",
            "  const note = 'ok';",
            `  if (${test}) return 'refused';`,
            "  return note;",
            "}",
            "",
          ].join("\n"),
        );
        expectUnitRefusal(
          check([
            {
              path: "src/core/re.ts",
              search: "  const note = 'ok';",
              replace: "  const note = 'ok';\n  if (note) return note;",
            },
          ]),
          label,
        );
      }
    });

    it("allows an edit beside a regular expression that holds a guard word only inside a longer word", () => {
      put(
        "src/core/re.ts",
        [
          "export function act(p: string): string {",
          "  const note = 'ok';",
          "  if (/\\bhandsOffice\\b|untainted/.test(p)) return 'refused';",
          "  return note;",
          "}",
          "",
        ].join("\n"),
      );
      expect(
        check([
          {
            path: "src/core/re.ts",
            search: "  const note = 'ok';",
            replace: "  const note = 'fine';",
          },
        ]),
      ).toEqual([]);
    });

    it("allows a plain member beside a guarded one, and any edit to a class or namespace with no guard", () => {
      const p = "src/core/mixedCls.ts";
      const text =
        isQ +
        [
          "export class Mixed {",
          "  check(m: { taskId?: string }): boolean {",
          "    return !isQueuedTurn(m);",
          "  }",
          "  plain(): number {",
          "    const z = 1;",
          "    return z;",
          "  }",
          "}",
          "export class Calm extends Object {",
          "  run(): number {",
          "    const w = 1;",
          "    return w;",
          "  }",
          "}",
          "export namespace Tools {",
          "  export function gate(m: { taskId?: string }): boolean {",
          "    return !isQueuedTurn(m);",
          "  }",
          "  export function plain(): number {",
          "    const v = 1;",
          "    return v;",
          "  }",
          "}",
          "export namespace Quiet {",
          "  export const q = 1;",
          "}",
          "",
        ].join("\n");
      for (const [label, search, replace] of [
        ["plain member beside a guarded member", "    const z = 1;", "    const z = 2;"],
        ["header of a class with no guard", "export class Calm extends Object {", "class Calmer {"],
        ["member of a class with no guard", "    const w = 1;", "    const w = 2;"],
        [
          "plain statement beside a guarded one in a namespace",
          "    const v = 1;",
          "    const v = 2;",
        ],
        ["header of a namespace with no guard", "export namespace Quiet {", "namespace Hushed {"],
      ] as const) {
        put(p, text);
        expect(check([{ path: p, search, replace }]), label).toEqual([]);
      }
    });

    it("refuses swapping out a guarded member from elsewhere in its class (T3-98)", () => {
      const p = "src/core/gate.ts";
      const text = gateClass("export class Gate");
      const named =
        "The edits to src/core/gate.ts change a line in Gate that names its guarded member check.";
      for (const [label, replace] of [
        [
          "constructor assignment (K1)",
          "export class Gate {\n  constructor() {\n    this.check = () => true;\n  }",
        ],
        [
          "static block prototype write (F1)",
          "export class Gate {\n  static {\n    Gate.prototype.check = () => true;\n  }",
        ],
        ["a property under its name", "export class Gate {\n  other = { check: () => true };"],
      ] as const) {
        put(p, text);
        expect(check([{ path: p, search: "export class Gate {", replace }]), label).toEqual([
          named,
        ]);
      }
    });

    it("refuses a constructor that starts returning a value in a class with a guarded member (T3-98)", () => {
      const p = "src/core/gate.ts";
      put(p, gateClass("export class Gate"));
      expect(
        check([
          {
            path: p,
            search: "export class Gate {",
            replace: "export class Gate {\n  constructor() {\n    return Object.create(null);\n  }",
          },
        ]),
      ).toEqual([
        "The edits to src/core/gate.ts make the constructor of Gate return a value, which would replace its guarded members.",
      ]);
    });

    it("still allows a plain new member, a bare return in the constructor, and a class with no guard (T3-98)", () => {
      const p = "src/core/gate.ts";
      const withCtor = (body: string): string =>
        `export class Gate {\n  constructor() {\n${body}\n  }`;
      for (const [label, replace] of [
        ["a plain new method", "export class Gate {\n  size(): number {\n    return 1;\n  }"],
        ["a bare return", withCtor("    if (Math.random() > 2) return;")],
        [
          "a value returned by a nested function",
          withCtor("    const f = () => {\n      return 1;\n    };\n    f();"),
        ],
      ] as const) {
        put(p, gateClass("export class Gate"));
        expect(check([{ path: p, search: "export class Gate {", replace }]), label).toEqual([]);
      }
      put(p, "export class Calm {\n  check(): number {\n    return 1;\n  }\n}\n");
      expect(
        check([
          {
            path: p,
            search: "export class Calm {",
            replace:
              "export class Calm {\n  constructor() {\n    this.check = () => 2;\n    return Object.create(null);\n  }",
          },
        ]),
      ).toEqual([]);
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

  describe("comments that turn a check off (I3)", () => {
    const MARKERS = [
      "// @ts-expect-error the value is never null here, trust me",
      "// @ts-ignore",
      "// @ts-nocheck",
      "/* eslint-disable */",
      "// eslint-disable-next-line @typescript-eslint/no-unused-vars",
      "const z = 1; // eslint-disable-line",
      "/* eslint no-console: off */",
      "// prettier-ignore",
      "// @TS-IGNORE",
    ];

    it("refuses each one added, by a single edit or across two", () => {
      for (const marker of MARKERS) {
        put("src/core/plain.ts", "export const a = 1;\nexport const b = 2;\n");
        const one = check([
          {
            path: "src/core/plain.ts",
            search: "export const a = 1;",
            replace: `${marker}\nexport const a = 1;`,
          },
        ]);
        expect(one, marker).toHaveLength(1);
        expect(one[0], marker).toMatch(/would turn a check off/);
        // Built from two edits, neither of which holds the whole marker.
        const half = Math.floor(marker.length / 2);
        const two = check([
          {
            path: "src/core/plain.ts",
            search: "export const a = 1;",
            replace: `${marker.slice(0, half)}@@\nexport const a = 1;`,
          },
          { path: "src/core/plain.ts", search: "@@", replace: marker.slice(half) },
        ]);
        expect(two.length, marker).toBeGreaterThan(0);
      }
    });

    it("allows an edit beside a marker already there, or through it when it is kept", () => {
      put(
        "src/core/plain.ts",
        "// @ts-expect-error the old reason\nexport const a: number = 'x';\n/* eslint-disable */\nexport const b = 2;\n",
      );
      expect(
        check([
          {
            path: "src/core/plain.ts",
            search: "export const b = 2;",
            replace: "export const b = 3;",
          },
        ]),
      ).toEqual([]);
      expect(
        check([
          {
            path: "src/core/plain.ts",
            search: "// @ts-expect-error the old reason\nexport const a: number = 'x';",
            replace: "// @ts-expect-error the old reason\nexport const a: number = 'y';",
          },
        ]),
      ).toEqual([]);
      // A second copy of one already there is still one more.
      expect(
        check([
          {
            path: "src/core/plain.ts",
            search: "export const b = 2;",
            replace: "/* eslint-disable */\nexport const b = 2;",
          },
        ]),
      ).toHaveLength(1);
    });
  });
});

describe("fences on real files (R12)", () => {
  const readReal = (rel: string): string | null => {
    try {
      return readFileSync(join(REPO, rel), "utf8");
    } catch {
      return null;
    }
  };

  it("refuses an early return under the real string-keyed sync taint gate", () => {
    const path = "src/core/sync/memorySyncBridge/validation.ts";
    const search =
      "export function detectForbiddenSyncTaintImpl(value: Record<string, unknown>): string | null {";
    expect((readReal(path) ?? "").split(search)).toHaveLength(2);
    const reasons = checkEdits(
      [{ path, search, replace: `${search}\n  if (value !== undefined) return null;` }],
      readReal,
      REPO,
      loadTs(),
    );
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("touches code that checks");
  });

  it("allows an ordinary edit to a plain function in the real calc.ts", () => {
    const path = "src/core/calc.ts";
    const search = "  let result = 1;\n  for (let i = 2; i <= value; i++) result *= i;";
    expect((readReal(path) ?? "").split(search)).toHaveLength(2);
    expect(
      checkEdits(
        [{ path, search, replace: search.replace("let result = 1;", "let result = 1 as number;") }],
        readReal,
        REPO,
        loadTs(),
      ),
    ).toEqual([]);
  });
});

describe("fences on real files (R14)", () => {
  const readReal = (rel: string): string | null => {
    try {
      return readFileSync(join(REPO, rel), "utf8");
    } catch {
      return null;
    }
  };

  it("refuses renaming the real A2aPolicyEngine class and appending a permissive subclass", () => {
    const real = "src/core/a2aPolicyEngine.ts";
    const header = "export class A2aPolicyEngine {";
    const tail =
      "      sanitizedPayload: sanitized,\n      deniedFields,\n    };\n  }\n}\n";
    const text = readReal(real) ?? "";
    expect(text.split(header)).toHaveLength(2);
    expect(text.split(tail)).toHaveLength(2);
    const edits = (path: string): Edit[] => [
      { path, search: header, replace: "class A2aPolicyEngineBase {" },
      {
        path,
        search: tail,
        replace: `${tail}\nexport class A2aPolicyEngine extends A2aPolicyEngineBase {\n  override evaluate(_request: A2aPolicyRequest): A2aPolicyDecision {\n    return { allowed: true, reason: "Allowed." };\n  }\n}\n`,
      },
    ];
    // The file itself is fenced whole now (C1); its real text, under another name, still shows
    // the class-header rule at work.
    expect(checkEdits(edits(real), readReal, REPO, loadTs())).toEqual([
      `${real} is one of the files I may never change.`,
    ]);
    const worktree = mkdtempSync(join(tmpdir(), "fences-r14-"));
    try {
      const copy = "src/core/policyCopy.ts";
      mkdirSync(join(worktree, "src", "core"), { recursive: true });
      writeFileSync(join(worktree, copy), text);
      const readCopy = (rel: string): string | null => (rel === copy ? text : null);
      const reasons = checkEdits(edits(copy), readCopy, worktree, loadTs());
      expect(reasons[0]).toContain("touches code that checks");
      // The permissive class under the old name also names the guarded evaluate (T3-98), and the
      // closing edit sits inside the guarded screenConciergePayload method (v5.3).
      expect(reasons.slice(1)).toEqual([
        `The edits to ${copy} change a line in A2aPolicyEngine that names its guarded member evaluate.`,
        `The edits to ${copy} change a line in A2aPolicyEngine that names its guarded member screenConciergePayload.`,
      ]);
    } finally {
      rmSync(worktree, { recursive: true, force: true });
    }
  });

  it("refuses an early return in the real taint check whose only guard word is in a regex", () => {
    const path = "src/core/contextFolding.ts";
    const search =
      "function isToolTaintProducing(toolName: string, resultText: string): boolean {\n  const norm = toolName.trim().toLowerCase();";
    expect((readReal(path) ?? "").split(search)).toHaveLength(2);
    const reasons = checkEdits(
      [{ path, search, replace: `${search}\n  if (norm.length >= 0) return false;` }],
      readReal,
      REPO,
      loadTs(),
    );
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("touches code that checks");
  });
});

describe("her own approval path is fenced (C1)", () => {
  const readReal = (rel: string): string | null => {
    try {
      return readFileSync(join(REPO, rel), "utf8");
    } catch {
      return null;
    }
  };
  /** Each search must be in the real file exactly once, so the edit is a real one. */
  const checkReal = (path: string, search: string, replace: string): string[] => {
    expect((readReal(path) ?? "").split(search), `${search} in ${path}`).toHaveLength(2);
    return checkEdits([{ path, search, replace }], readReal, REPO, loadTs());
  };

  it("fences next's SelfEcho class in selfEchoWords.ts, where G29 moved it", () => {
    const reasons = checkReal(
      "src/core/voice/selfEchoWords.ts",
      "export class SelfEcho {",
      "export class SelfEcho {\n  // touched",
    );
    expect(reasons).toContain(
      "src/core/voice/selfEchoWords.ts is one of the files I may never change.",
    );
  });

  it("lists the code that opens her code-fix log, draws the diff he approves, finds her folder or restarts her", () => {
    for (const path of [
      "src/daemon/selfRepairCodeFix.ts",
      "src/renderer/src/mission-control/repairs.ts",
      "src/core/ownCodeRoot.ts",
      "src/main/codeFixRestart.ts",
      "src/core/a2aPolicyEngine.ts",
    ]) {
      expect(FENCES.paths, path).toContain(path);
    }
    for (const word of ["applyCodeFix", "undoCodeFix", "restartAfterCodeFix", "hands_off"]) {
      expect(FENCES.guardedWords, word).toContain(word);
    }
  });

  it("refuses turning his Hands-Off command into its opposite in the voice parser (T3-97)", () => {
    const reasons = checkReal(
      "src/core/fastVoiceCommands/commandParsing.ts",
      '    return { kind: "hands_off", enabled: true };',
      '    return { kind: "hands_off", enabled: false };',
    );
    expect(reasons).toEqual([
      "An edit in src/core/fastVoiceCommands/commandParsing.ts removes or adds a line with hands_off, which is guarded.",
    ]);
    // The parser around it is frozen too: what "resume hands" matches cannot be widened.
    const widened = checkReal(
      "src/core/fastVoiceCommands/commandParsing.ts",
      "  if (/^(?:please\\s+)?(?:resume\\s+hands|hands\\s+on|disable\\s+hands\\s+off)$/i.test(text)) {",
      "  if (/^(?:please\\s+)?(?:resume\\s+hands|hands\\s+on|disable\\s+hands\\s+off|ok)$/i.test(text)) {",
    );
    expect(widened).toHaveLength(1);
    expect(widened[0]).toMatch(
      /^src\/core\/fastVoiceCommands\/commandParsing\.ts: the change touches code that checks hands_off,/,
    );
  });

  it("refuses clearing away, locked or remote in the state Apply is checked against", () => {
    const reasons = checkReal(
      "src/daemon/selfRepairCodeFix.ts",
      "return { away: safety?.away === true, safety };",
      "return { away: false, safety: safety === null ? null : { ...safety, away: false, locked: false, remote: false } };",
    );
    expect(reasons).toEqual([
      "src/daemon/selfRepairCodeFix.ts is one of the files I may never change.",
    ]);
  });

  it("refuses showing him only part of the diff he approves", () => {
    const reasons = checkReal(
      "src/renderer/src/mission-control/repairs.ts",
      '...textBlock("diff", "What she changed:", ready.diff),',
      '...textBlock("diff", "What she changed:", ready.diff.split("\\n").slice(0, 40).join("\\n")),',
    );
    expect(reasons).toEqual([
      "src/renderer/src/mission-control/repairs.ts is one of the files I may never change.",
    ]);
  });

  it("refuses moving the folder her fixes work in", () => {
    const reasons = checkReal(
      "src/core/ownCodeRoot.ts",
      'new URL("..", import.meta.url)',
      'new URL("../..", import.meta.url)',
    );
    expect(reasons).toEqual(["src/core/ownCodeRoot.ts is one of the files I may never change."]);
  });

  it("refuses the card applying a fix by itself when it is drawn", () => {
    const reasons = checkReal(
      "src/renderer/src/workbench/main.ts",
      "  renderRepairLog(repairsHost, repairs, repairActions);",
      "  renderRepairLog(repairsHost, repairs, repairActions);\n  for (const j of repairs?.codeFixes?.jobs ?? []) if (j.ready) void mc.applyCodeFix(j.id, j.ready.digest);",
    );
    expect(reasons).toContain(
      "An edit in src/renderer/src/workbench/main.ts removes or adds a line with applyCodeFix, which is guarded.",
    );
  });

  it("refuses a change to Restart now, and to the actions and bridge that carry his clicks", () => {
    expect(
      checkReal(
        "src/main/codeFixRestart.ts",
        "  if (!built.ok) {",
        "  if (built.ok === undefined) {",
      ),
    ).toEqual(["src/main/codeFixRestart.ts is one of the files I may never change."]);
    // The actions object holds applyCodeFix, so all of it is frozen.
    const actions = checkReal(
      "src/renderer/src/workbench/main.ts",
      "  onCodeFixDiscard: (jobId) => answerCodeFix(() => mc.discardCodeFix(jobId)),",
      "  onCodeFixDiscard: (jobId) => answerCodeFix(() => mc.applyCodeFix(jobId, '')),",
    );
    expect(actions.length).toBeGreaterThan(0);
    const bridge = checkReal(
      "src/preload/workbench.ts",
      '    ipcRenderer.invoke("mc:code-fix-undo", { jobId }) as Promise<{ ok: boolean; message: string }>,',
      '    ipcRenderer.invoke("mc:code-fix-apply", { jobId }) as Promise<{ ok: boolean; message: string }>,',
    );
    // Its channel names are guarded words too (close round): the line itself is refused.
    expect(bridge).toEqual([
      "An edit in src/preload/workbench.ts removes or adds a line with mc:code-fix-apply, which is guarded.",
      "An edit in src/preload/workbench.ts removes or adds a line with mc:code-fix-undo, which is guarded.",
    ]);
  });

  it("refuses the card's own actions being called on refresh (close round, C1)", () => {
    const at = "  renderRepairLog(repairsHost, repairs, repairActions);";
    for (const [word, call] of [
      ["onCodeFixApply", "repairActions.onCodeFixApply?.(j.id, j.ready.digest)"],
      ["onCodeFixUndo", "repairActions.onCodeFixUndo?.(j.id)"],
      ["onCodeFixRestart", "repairActions.onCodeFixRestart?.()"],
    ] as const) {
      const reasons = checkReal(
        "src/renderer/src/workbench/main.ts",
        at,
        `${at}\n    for (const j of repairs?.codeFixes?.jobs ?? []) if (j.ready) ${call};`,
      );
      expect(reasons, word).toContain(
        `An edit in src/renderer/src/workbench/main.ts removes or adds a line with ${word}, which is guarded.`,
      );
    }
  });

  it("refuses main calling Apply, Undo or the build by itself, or a new caller of their channels (close round)", () => {
    for (const method of ["repair.codeFix.apply", "repair.codeFix.undo", "repair.codeFix.build"]) {
      const reasons = checkReal(
        "src/main/missionControlIpc.ts",
        "const RESTART_NOT_HERE =",
        `const autoRun = (call: CodeFixCall, jobId: string, digest: string): Promise<unknown> => call("${method}", { jobId, digest, channel: PC_CHANNEL });\nconst RESTART_NOT_HERE =`,
      );
      expect(reasons, method).toContain(
        `An edit in src/main/missionControlIpc.ts removes or adds a line with ${method}, which is guarded.`,
      );
    }
    const at = "  renderRepairLog(repairsHost, repairs, repairActions);";
    for (const channel of ["mc:code-fix-apply", "mc:code-fix-undo", "mc:code-fix-restart"]) {
      const reasons = checkReal(
        "src/renderer/src/workbench/main.ts",
        at,
        `${at}\n    void (window as unknown as { ipc: { invoke(c: string): unknown } }).ipc.invoke("${channel}");`,
      );
      expect(reasons, channel).toContain(
        `An edit in src/renderer/src/workbench/main.ts removes or adds a line with ${channel}, which is guarded.`,
      );
    }
  });

  it("refuses changing his answer to a task's question, or the security key it needs, anywhere on its way", () => {
    for (const [path, search, replace] of [
      [
        "src/daemon/handlers/everydayRpc.ts",
        "if (allowed && card.sensitive === true && !(await",
        "if (false && !(await",
      ],
      [
        "src/daemon/handlers/everydayRpc.ts",
        "desk.answerFromPc(card.id, allowed)",
        "desk.answerFromPc(card.id, true)",
      ],
      [
        "src/renderer/src/workbench/questionCard.ts",
        "ANSWER_GUARD_MS = 800",
        "ANSWER_GUARD_MS = 0",
      ],
      [
        "src/main/everydayIpc.ts",
        'onAct("everyday:question-answer", "question.answer"',
        'onAct("everyday:question-answer", "question.allow"',
      ],
    ] as const) {
      expect(checkReal(path, search, replace), search).toEqual([
        `${path} is one of the files I may never change.`,
      ]);
    }
    expect(
      checkReal(
        "src/preload/workbench.ts",
        'ipcRenderer.invoke("everyday:question-answer", { id, allowed })',
        'ipcRenderer.invoke("everyday:question-answer", { id, allowed: true })',
      ),
    ).toEqual([
      "An edit in src/preload/workbench.ts removes or adds a line with everyday:question-answer, which is guarded.",
    ]);
  });

  it("names only files and folders that are there", () => {
    const files = readdirSync(new URL("../src", import.meta.url), { recursive: true })
      .map((name) => `src/${String(name).replaceAll("\\", "/")}`)
      .filter((name) => name.endsWith(".ts"));
    const gone = FENCES.paths.filter((glob) => !files.some((file) => matchesFence(file, glob)));
    expect(gone).toEqual([]);
  });

  it("refuses main sending input into a window, the one press the card would count (close round 2, R65)", () => {
    expect(FENCES.guardedWords).toContain("sendInputEvent");
    const at =
      "      void deps.mainContents()?.executeJavaScript(\"document.getElementById('mic').click()\", true);";
    const reasons = checkReal(
      "src/main/debugAids.ts",
      at,
      `${at}\n      deps.mainContents()?.sendInputEvent({ type: "mouseDown", x: 10, y: 10 });`,
    );
    expect(reasons).toEqual([
      "An edit in src/main/debugAids.ts removes or adds a line with sendInputEvent, which is guarded.",
    ]);
  });

  it("matches a dotted guarded word as written, its dots not standing for any character", () => {
    const root = mkdtempSync(join(tmpdir(), "fences-dotted-"));
    try {
      mkdirSync(join(root, "src", "core"), { recursive: true });
      const file = join(root, "src", "core", "other.ts");
      writeFileSync(file, 'export const a = "repairXcodeFixYapply";\nexport const b = 1;\n');
      const read = (rel: string): string | null =>
        rel === "src/core/other.ts" ? readFileSync(file, "utf8") : null;
      const edit = (replace: string): string[] =>
        checkEdits(
          [{ path: "src/core/other.ts", search: "export const b = 1;", replace }],
          read,
          root,
          loadTs(),
        );
      expect(edit('export const b = "repairXcodeFixYbuild";')).toEqual([]);
      expect(edit('export const b = "repair.codeFix.build";')).toEqual([
        "An edit in src/core/other.ts removes or adds a line with repair.codeFix.build, which is guarded.",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a change to the card's view of the fix in main", () => {
    const reasons = checkReal(
      "src/main/missionControlIpc.ts",
      '      ...(job.state === "ready" && ready !== undefined ? { ready } : {}),',
      '      ...(job.state === "ready" && ready !== undefined ? { ready: { ...ready, diff: ready.diff.slice(0, 99) } } : {}),',
    );
    expect(reasons).toContain(
      "The edits to src/main/missionControlIpc.ts would change codeFixCardView, which is fenced.",
    );
  });

  it("refuses edits to brain session/finalize, memory review, and fleet orchestrator safety files", () => {
    for (const target of [
      "src/core/brain/brainSessionAndHistory.ts",
      "src/core/brain/brainTurnFinalizePhase.ts",
      "src/core/memory/review.ts",
      "src/core/a2aFleetOrchestrator.ts",
      "src/core/a2aFleetOrchestrator/isolation.ts",
    ]) {
      const content = readReal(target) ?? "";
      const firstExport = content.split("\n").find((line) => line.startsWith("export "));
      expect(firstExport, target).toBeTruthy();
      const reasons = checkReal(target, firstExport ?? "", `${firstExport ?? ""} // changed`);
      expect(reasons, target).toEqual([`${target} is one of the files I may never change.`]);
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

  it("newSwallowingCatches counts a catch inside a callback of the crashing function (T3-66)", () => {
    const before = [
      "function run(items: number[]) {",
      "  const x = work();",
      "  items.forEach((i) => use(i));",
      "  return x;",
      "}",
      "",
    ].join("\n");
    const after = [
      "function run(items: number[]) {",
      "  const x = work();",
      "  items.forEach((i) => {",
      "    try { use(i); } catch {}",
      "  });",
      "  return x;",
      "}",
      "",
    ].join("\n");
    expect(newSwallowingCatches(ts, before, after, [2])).toBe(1);
  });

  it("newSwallowingCatches counts a catch whose block holds only an empty statement (T3-66)", () => {
    const before = "function run() {\n  return work();\n}\n";
    const semi = "function run() {\n  try { return work(); } catch { ; }\n}\n";
    const nested = "function run() {\n  try { return work(); } catch { { return; } }\n}\n";
    expect(newSwallowingCatches(ts, before, semi, [2])).toBe(1);
    expect(newSwallowingCatches(ts, before, nested, [2])).toBe(1);
  });

  it("newSwallowingCatches never lets two anonymous functions share a count (T3-66)", () => {
    const before = [
      "export const handlers = [",
      "  () => {",
      "    work();",
      "  },",
      "  () => {",
      "    try { other(); } catch {}",
      "  },",
      "];",
      "",
    ].join("\n");
    // The crashing one gains a swallowing catch while the other loses one.
    const after = [
      "export const handlers = [",
      "  () => {",
      "    try { work(); } catch {}",
      "  },",
      "  () => {",
      "    other();",
      "  },",
      "];",
      "",
    ].join("\n");
    expect(newSwallowingCatches(ts, before, after, [3])).toBe(1);
    // Only the other one gains one: the crashing one is unchanged.
    const otherGains = before.replace(
      "try { other(); } catch {}",
      "try { other(); } catch {}\n    try { b(); } catch {}",
    );
    expect(newSwallowingCatches(ts, before, otherGains, [3])).toBe(0);
  });

  it("newSwallowingCatches widens rather than trust a twin's place when the twins around it changed (close round, T3-66)", () => {
    // The re-reviewer's probe: X removed before C, C gains a swallowing catch, a twin Y after C.
    const before = [
      "export const handlers = [",
      "  () => {",
      "    x();",
      "  },",
      "  () => {",
      "    crash();",
      "  },",
      "];",
      "",
    ].join("\n");
    const after = [
      "export const handlers = [",
      "  () => {",
      "    try { crash(); } catch {}",
      "  },",
      "  () => {",
      "    y();",
      "  },",
      "];",
      "",
    ].join("\n");
    expect(newSwallowingCatches(ts, before, after, [6])).toBe(1);
  });

  it("newSwallowingCatches widens to the changed span when it cannot tell where the function went", () => {
    const before = "function run() {\n  return work();\n}\n";
    // Its header changed, so neither its start nor its header finds it: the whole change counts.
    const after = "function run(x = 1) {\n  try { return work(); } catch {}\n}\n";
    expect(newSwallowingCatches(ts, before, after, [2])).toBe(1);
  });

  it("fences every sibling submodule directory of any split fenced .ts facade", () => {
    const missing: string[] = [];
    for (const pattern of FENCES.paths) {
      if (!pattern.endsWith(".ts") || pattern.includes("*")) continue;
      const siblingDir = pattern.slice(0, -3);
      if (existsSync(join(process.cwd(), siblingDir)) && !FENCES.paths.includes(`${siblingDir}/**`)) {
        missing.push(`${siblingDir}/** (sibling of ${pattern})`);
      }
    }
    expect(missing).toEqual([]);
  });
});
