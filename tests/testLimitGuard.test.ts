/**
 * No test's own time limit cuts Windows' 60 s (group decision G10, 2026-12-13).
 *
 * Both Vitest configs give every Windows test and hook 60 s, because starting a process there
 * costs several times as much. A test's own limit replaces the config's, so a bare `}, 20_000);`
 * added for a busy Linux run lowers Windows to 20 s, and a stall of the whole Windows runner then
 * fails a test that is not hung. Every limit below 60 s goes through `testLimit` (at least 60 s on
 * Windows) or, for a limit that is itself a speed check, `exactLimit` with a comment saying why.
 * See tests/helpers/testLimit.ts, and tests/helpers/limitPositions.ts for what counts as a limit.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { limitPositions } from "./helpers/limitPositions.ts";
import { exactLimit, limitOn, testLimit, WINDOWS_LIMIT_FLOOR_MS } from "./helpers/testLimit.ts";

const TESTS = import.meta.dirname;
const HEAD =
  'import { afterAll, beforeAll, describe, it, onTestFinished, test, vi } from "vitest";\n';

/** `line verdict` for each limit in `body`, which is given the vitest import above. */
function verdicts(body: string): string[] {
  return limitPositions("sample.test.ts", HEAD + body).map((p) => `${p.line - 1} ${p.verdict}`);
}

describe("testLimit and exactLimit", () => {
  it("never give a Windows limit below 60 s, and change nothing elsewhere", () => {
    expect(WINDOWS_LIMIT_FLOOR_MS).toBe(60_000);
    expect(limitOn("win32", 20_000)).toBe(60_000);
    expect(limitOn("win32", 90_000)).toBe(90_000);
    expect(limitOn("linux", 20_000)).toBe(20_000);
    expect(limitOn("darwin", 20_000)).toBe(20_000);
    expect(testLimit(20_000)).toBe(limitOn(process.platform, 20_000));
    expect(exactLimit(2_000)).toBe(2_000);
  });
});

describe("the limit finder", () => {
  it("flags a limit below 60 s in every place Vitest reads one", () => {
    expect(
      verdicts(
        [
          'it("a", async () => {}, 20_000);',
          'test("b", { timeout: 30_000 }, async () => {});',
          'it("c", async () => {}, { timeout: 15_000 });',
          'describe("d", { timeout: 45_000 }, () => {});',
          "beforeAll(async () => {}, 30_000);",
          "afterAll(async () => {}, 40_000);",
          'it.skip("e", async () => {}, 20_000);',
          'it.each([1, 2])("f %i", async () => {}, 20_000);',
          'describe.skipIf(process.platform === "win32")("g", () => {}, 20_000);',
          "vi.setConfig({ testTimeout: 10_000, hookTimeout: 20_000 });",
          'it.each`a ${1}`("h $a", async () => {}, 20_000);',
          'test("i", { "timeout": 20_000 }, async () => {});',
          "onTestFinished(async () => {}, 20_000);",
        ].join("\n"),
      ),
    ).toEqual([
      "1 cuts-windows",
      "2 cuts-windows",
      "3 cuts-windows",
      "4 cuts-windows",
      "5 cuts-windows",
      "6 cuts-windows",
      "7 cuts-windows",
      "8 cuts-windows",
      "9 cuts-windows",
      "10 cuts-windows",
      "10 cuts-windows",
      "11 cuts-windows",
      "12 cuts-windows",
      "13 cuts-windows",
    ]);
  });

  it("follows a test function kept under another name", () => {
    expect(
      verdicts(
        [
          'const onAPosixHost = it.skipIf(process.platform === "win32");',
          "const runLive = Math.random() > 2 ? it : it.skip;",
          "const nested = onAPosixHost;",
          'onAPosixHost("a", async () => {}, 20_000);',
          'runLive("b", async () => {}, 20_000);',
          'nested("c", async () => {}, 20_000);',
        ].join("\n"),
      ),
    ).toEqual(["4 cuts-windows", "5 cuts-windows", "6 cuts-windows"]);
  });

  it("flags a named limit unless it is a same-file const of at least 60 s", () => {
    expect(
      verdicts(
        [
          "const SHORT_MS = 30_000;",
          "const LONG_MS = 120_000;",
          "let CHANGING_MS = 90_000;",
          'it("a", async () => {}, SHORT_MS);',
          'it("b", async () => {}, LONG_MS);',
          'it("c", async () => {}, CHANGING_MS);',
          'it("d", async () => {}, IMPORTED_MS);',
          'it("e", async () => {}, 2 * 60_000);',
        ].join("\n"),
      ),
    ).toEqual(["4 cuts-windows", "5 ok", "6 cuts-windows", "7 cuts-windows", "8 cuts-windows"]);
  });

  it("passes testLimit, a literal of 60 s or more, and exactLimit only with a reason", () => {
    expect(
      verdicts(
        [
          'it("a", async () => {}, testLimit(20_000));',
          'it("b", { timeout: testLimit(30_000) }, async () => {});',
          'it("c", async () => {}, 60_000);',
          "beforeAll(async () => {}, 180_000);",
          "// A speed check: the cached path must answer within 2 s.",
          'it("d", async () => {}, exactLimit(2_000));',
          'it("e", async () => {}, exactLimit(2_000));',
          'it("f", async () => {}, exactLimit(2_000)); // a speed check: answers within 2 s',
        ].join("\n"),
      ),
    ).toEqual(["1 ok", "2 ok", "3 ok", "4 ok", "6 ok", "7 exact-without-reason", "8 ok"]);
  });

  it("leaves timers, waits and a file's own `test` function alone", () => {
    expect(
      verdicts(
        [
          "setTimeout(() => {}, 1_500);",
          "await vi.waitFor(() => {}, { timeout: 5_000 });",
          'it("a", async () => {',
          "  setTimeout(() => {}, 30_000);",
          "  await vi.waitFor(() => {}, { timeout: 30_000 });",
          "});",
        ].join("\n"),
      ),
    ).toEqual([]);
    expect(
      limitPositions(
        "own.test.ts",
        [
          'import { expect, it as check } from "vitest";',
          "function test(rules: object, opts: object) { return { rules, opts }; }",
          "test({ inOrder: true }, { timeout: 1 });",
          'check("renamed import", async () => {}, 20_000);',
        ].join("\n"),
      ).map((p) => `${p.line} ${p.verdict}`),
    ).toEqual(["4 cuts-windows"]);
  });
});

// Every TypeScript file under tests/, not only the test files: tests/setup.ts registers hooks
// that run in every file of both suites, and a helper can register them too.
describe("every file under tests/", () => {
  it(
    "gives no test, suite or hook a limit that cuts Windows' 60 s",
    () => {
      const files: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) walk(path);
          else if (/\.[cm]?tsx?$/.test(entry.name)) files.push(path);
        }
      };
      walk(TESTS);
      expect(files.length).toBeGreaterThan(500);
      expect(files).toContain(join(TESTS, "setup.ts"));

      const bad = files.flatMap((file) =>
        limitPositions(file, readFileSync(file, "utf8"))
          .filter((p) => p.verdict !== "ok")
          .map((p) => `${relative(TESTS, file)}:${p.line} ${p.node.getText()} (${p.verdict})`),
      );
      expect(
        bad,
        "Each limit below 60 s cuts Windows' 60 s: wrap it in testLimit(…) from " +
          "tests/helpers/testLimit.ts, or, for a speed check, in exactLimit(…) with a " +
          "comment saying why",
      ).toEqual([]);
    },
    testLimit(30_000),
  );
});
