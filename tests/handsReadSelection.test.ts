import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { Hands } from "../src/core/hands.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { announceHostSkip, hostToolRequired } from "./helpers/hostTools.ts";
import { testLimit } from "./helpers/testLimit.ts";

class FakeHelper extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  requests: Record<string, unknown>[] = [];
  constructor(reply: (request: Record<string, unknown>) => Record<string, unknown>) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as Record<string, unknown>;
        this.requests.push(request);
        this.stdout.write(
          `${JSON.stringify({ id: request["id"], ok: true, ...reply(request) })}\n`,
        );
      }
    });
  }
  kill(): boolean {
    return true;
  }
}

function handsAnswering(reply: Record<string, unknown>): { hands: Hands; helper: FakeHelper } {
  const helper = new FakeHelper(() => reply);
  const hands = new Hands({
    script: "/opt/ai-chan/hands/hands.py",
    start: () => helper as unknown as ChildProcessWithoutNullStreams,
  });
  return { hands, helper };
}

describe("Hands.readSelection", () => {
  it("asks the helper for read_selection and maps a text answer", async () => {
    const { hands, helper } = handsAnswering({
      text: "WARNING: x",
      toolkit: "konsole",
      app: "konsole",
      pid: 7,
      start: 3,
      end: 13,
      cut: false,
    });
    expect(await hands.readSelection()).toEqual({
      text: "WARNING: x",
      toolkit: "konsole",
      app: "konsole",
      pid: 7,
      start: 3,
      end: 13,
      cut: false,
    });
    expect(helper.requests[0]?.["op"]).toBe("read_selection");
    await hands.dispose();
  });

  it("maps a none answer", async () => {
    const { hands } = handsAnswering({ none: "not-on-bus" });
    expect(await hands.readSelection()).toEqual({ none: "not-on-bus" });
    await hands.dispose();
  });

  it("delegates to the adapter, and says not-on-bus when the adapter cannot read", async () => {
    const read = { none: "no-focus" } as const;
    const withRead = new Hands({
      script: "/x/hands.py",
      adapter: {
        accessibilityTree: { readSelection: () => Promise.resolve(read) },
      } as unknown as PlatformAdapter,
    });
    expect(await withRead.readSelection()).toEqual(read);
    const without = new Hands({
      script: "/x/hands.py",
      adapter: { accessibilityTree: {} } as unknown as PlatformAdapter,
    });
    expect(await without.readSelection()).toEqual({ none: "not-on-bus" });
  });
});

const HANDS_PY = resolve(import.meta.dirname, "..", "hands", "hands.py");
const PYTHON_MISSING =
  process.platform === "linux" && spawnSync("python3", ["--version"]).status !== 0;
if (PYTHON_MISSING && !hostToolRequired()) {
  announceHostSkip("handsReadSelection", "python3 (to load hands.py) is not installed");
}

function python(body: string[]): { lines: string[]; stderr: string; status: number | null } {
  const script = [
    "import importlib.util, sys, time",
    'spec = importlib.util.spec_from_file_location("hands_under_test", sys.argv[1])',
    "hands = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(hands)",
    ...body,
  ].join("\n");
  const ran = spawnSync("python3", ["-I", "-c", script, HANDS_PY], {
    encoding: "utf8",
    timeout: 20_000,
  });
  return { lines: ran.stdout.trim().split("\n"), stderr: ran.stderr, status: ran.status };
}

describe.skipIf(process.platform !== "linux" || (PYTHON_MISSING && !hostToolRequired()))(
  "hands.py read_selection helpers",
  () => {
    it(
      "reads Konsole's padded grid by row, with and without the row width",
      () => {
        const ran = python([
          "W = 110",
          'rows = ["WARNING: zebra", "  int x = 1;", "", "last"]',
          // Blank cells read as newlines; a row is its text then padding.
          'grid = "".join(r + "\\n" * (W - len(r)) for r in rows)',
          // get_text(i, j) returns one character past j.
          "def text_at(i, j): return grid[i:j + 1]",
          "start, end = 5, 3 * W + 4",
          "expect = 'NG: zebra\\n  int x = 1;\\n\\nlast'",
          "print(hands.konsole_selection(text_at, start, end, W) == expect)",
          // Without the width a run of blank cells ends a row (blank lines are dropped).
          "loose = hands.konsole_selection(text_at, start, end)",
          'print(loose.split("\\n")[0] == "NG: zebra", "last" in loose)',
          "print(hands.konsole_row_width(grid[:-1] + 'x', len(grid)))",
          // A huge range reads only enough rows, and the answer is cut.
          "big = hands.konsole_selection(lambda i, j: 'abc\\n' * ((j - i) // 4 + 1), 0, 10**9, 0)",
          "print(len(big) <= hands.SELECTION_LIMIT, len(big) > 4000)",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["True", "True True", "0", "True True"]);
        expect(ran.status).toBe(0);
      },
      testLimit(20_000),
    );

    it(
      "joins browser pieces: cells by tab, rows by newline, U+FFFC dropped, and stays small",
      () => {
        const ran = python([
          "pieces = [('document web','\\ufffc'),('table','\\ufffc\\ufffc'),('table row','\\ufffc')," +
            "('table cell','    int zebra = 41;'),('table row','\\ufffc\\ufffc'),('table cell','11')," +
            "('table cell','+    int ZEBRA_42 = 42')]",
          "print(repr(hands.join_selected_pieces(pieces)))",
          "started = time.monotonic()",
          "huge = hands.join_selected_pieces([('paragraph', 'x' * 1000)] * 200)",
          "print(len(huge) <= 4001, len(huge) > 4000, time.monotonic() - started < 1)",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          String.raw`'    int zebra = 41;\n11\t+    int ZEBRA_42 = 42'`,
          "True True True",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "never turns the switch on, and answers not-on-bus when the bus is not there",
      () => {
        const ran = python([
          "def boom(*a): raise AssertionError('switched')",
          "hands.controls._switch_on = boom",
          "hands.HAVE_GI = False",
          "print(hands.handle({'op': 'read_selection'}))",
          "class Desk:",
          "    def get_child_count(self): return 0",
          "class FakeAtspi:",
          "    @staticmethod",
          "    def init(): pass",
          "    @staticmethod",
          "    def set_timeout(a, b): pass",
          "    @staticmethod",
          "    def get_desktop(n): return Desk()",
          "hands.HAVE_GI = True",
          "hands.Atspi = FakeAtspi",
          "print(hands.handle({'op': 'read_selection'}))",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["{'none': 'not-on-bus'}", "{'none': 'not-on-bus'}"]);
      },
      testLimit(20_000),
    );
  },
);
