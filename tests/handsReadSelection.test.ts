import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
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

/** Ended together: each fake helper never exits, so ending one waits a moment for it. */
const opened: Hands[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((hands) => hands.dispose()));
});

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

  it("maps where the selection is, and drops a malformed place rather than guess", async () => {
    const where = {
      frame: "/org/a11y/atspi/accessible/7",
      spans: [{ path: [0, 2, 1], start: 3, end: 13 }],
      digest: "d".repeat(64),
      box: { x: 4, y: 40, width: 80, height: 15 },
    };
    const read = {
      text: "WARNING: x",
      toolkit: "konsole",
      app: "konsole",
      pid: 7,
      start: 3,
      end: 13,
      cut: false,
    };
    const answered = async (given: unknown): Promise<unknown> => {
      const { hands } = handsAnswering({ ...read, where: given });
      opened.push(hands);
      return hands.readSelection();
    };
    expect(await answered(where)).toEqual({ ...read, where });
    // A place with no box (its extents could not be read) is kept: it can still be found again.
    expect(await answered({ ...where, box: null })).toEqual({
      ...read,
      where: { ...where, box: null },
    });
    for (const bad of [
      { ...where, spans: [{ path: [-1], start: 3, end: 13 }] },
      { ...where, spans: [{ path: [0], start: 13, end: 3 }] },
      { ...where, spans: [] },
      { ...where, frame: undefined },
      { ...where, digest: 42 },
      { ...where, box: { x: 4, y: 40, width: "wide", height: 15 } },
    ]) {
      expect(await answered(bad)).toEqual(read);
    }
  });
});

describe("Hands.selectionExtents", () => {
  const target = {
    pid: 7,
    frame: "/org/a11y/atspi/accessible/7",
    spans: [{ path: [0, 2, 1], start: 3, end: 13 }],
  };
  const digest = "d".repeat(64);

  it("asks the helper for selection_extents by pid, window and spans, and maps its answer", async () => {
    const box = { x: 4, y: 40, width: 80, height: 15 };
    const answered = async (reply: Record<string, unknown>): Promise<unknown> => {
      const { hands, helper } = handsAnswering(reply);
      opened.push(hands);
      const answer = await hands.selectionExtents(target);
      expect(helper.requests[0]).toMatchObject({ op: "selection_extents", ...target });
      return answer;
    };
    expect(await answered({ digest, box })).toEqual({ digest, box });
    expect(await answered({ none: "gone" })).toEqual({ none: "gone" });
    expect(await answered({ none: "not-on-bus" })).toEqual({ none: "not-on-bus" });
    expect(await answered({ digest, box: { x: 1 } })).toEqual({ digest, box: null });
    expect(await answered({})).toEqual({ none: "gone" });
  });

  it("delegates to the adapter, and says not-on-bus when the adapter cannot read", async () => {
    const answer = { none: "gone" } as const;
    const withRead = new Hands({
      script: "/x/hands.py",
      adapter: {
        accessibilityTree: { selectionExtents: () => Promise.resolve(answer) },
      } as unknown as PlatformAdapter,
    });
    expect(await withRead.selectionExtents(target)).toEqual(answer);
    const without = new Hands({
      script: "/x/hands.py",
      adapter: { accessibilityTree: {} } as unknown as PlatformAdapter,
    });
    expect(await without.selectionExtents(target)).toEqual({ none: "not-on-bus" });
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

const FAKE_BUS = [
  "class Bus: apps = []; picks = []",
  "bus = Bus()",
  "class Rect: pass",
  "class Node:",
  "    def __init__(self, role, children=None, ifaces=None):",
  "        self.role, self.children, self.ifaces = role, children or [], ifaces or []",
  "        self.active, self.selection, self.texts = False, None, ''",
  "    def get_role_name(self): return self.role",
  "    def get_interfaces(self): return self.ifaces",
  "    def get_child_count(self): return len(self.children)",
  "    def get_child_at_index(self, i): return self.children[i]",
  "    def get_state_set(self): return self",
  "    def contains(self, state): return self.active",
  "class App:",
  "    def __init__(self, name, frame): self.name, self.frame = name, frame",
  "    def get_name(self): return self.name",
  "    def get_process_id(self): return 99",
  "    def get_toolkit_name(self): return 'Qt'",
  "    def get_child_count(self): return 1",
  "    def get_child_at_index(self, i): return self.frame",
  "class Desk:",
  "    def get_child_count(self): return len(bus.apps)",
  "    def get_child_at_index(self, i): return bus.apps[i]",
  "class TextApi:",
  "    @staticmethod",
  "    def get_n_selections(n): return 1 if n.selection else 0",
  "    @staticmethod",
  "    def get_selection(n, i):",
  "        r = Rect(); r.start_offset, r.end_offset = n.selection; return r",
  "    @staticmethod",
  "    def get_text(n, i, j): return n.texts[i:j]",
  "    @staticmethod",
  "    def get_character_count(n): return len(n.texts)",
  "class DocApi:",
  "    @staticmethod",
  "    def get_text_selections(n): return bus.picks",
  "class StateType: ACTIVE = 1",
  "class FakeAtspi:",
  "    StateType = StateType; Text = TextApi; Document = DocApi",
  "    @staticmethod",
  "    def init(): pass",
  "    @staticmethod",
  "    def set_timeout(a, b): pass",
  "    @staticmethod",
  "    def get_desktop(n): return Desk()",
  "class FakeGLib: Error = OSError",
  "hands.HAVE_GI, hands.Atspi, hands.GLib = True, FakeAtspi, FakeGLib",
  "def boom(*a): raise AssertionError('switched')",
  "hands.controls._switch_on = boom",
].join("\n");

/**
 * The fake bus's places, after FAKE_BUS: each object knows its parent and its index there
 * (`link`), a text object's range box comes from `box(i, j)`, its own box's corner from `corner`,
 * its size from `size`, and every range-extents ask is kept in `asked`. `again(w)` asks for a
 * place once more, as the daemon does.
 */
const WHERE_BUS = [
  "import json",
  "asked = []",
  "class Box:",
  "    def __init__(s, x, y, w, h): s.x, s.y, s.width, s.height = x, y, w, h",
  "def link(node, parent, index):",
  "    node.parent, node.index = parent, index",
  "    for i, child in enumerate(node.children): link(child, node, i)",
  "Node.get_parent = lambda self: getattr(self, 'parent', None)",
  "Node.get_index_in_parent = lambda self: getattr(self, 'index', -1)",
  "Node.box = None",
  "Node.corner, Node.size = (0, 0), (900, 600)",
  // Its own id on the bus, which no other object has.
  "Node.path = property(lambda self: f'/org/a11y/atspi/accessible/{id(self)}')",
  "App.get_toolkit_version = lambda self: '6.8.1'",
  "Node.showing = True",
  "class States:",
  "    def __init__(s, n): s.n = n",
  "    def contains(s, state): return s.n.showing if state == 3 else s.n.contains(state)",
  "Node.get_state_set = lambda self: States(self)",
  "FakeAtspi.StateType.SHOWING = 3",
  "class CoordType: WINDOW = 1",
  "class WhereText(TextApi):",
  "    @staticmethod",
  "    def get_range_extents(n, i, j, edge):",
  "        asked.append((i, j))",
  "        return Box(*n.box(i, j)) if n.box else Box(0, 0, 0, 0)",
  "class CompApi:",
  "    @staticmethod",
  "    def get_extents(n, edge): return Box(*n.corner, *n.size)",
  "FakeAtspi.Text, FakeAtspi.CoordType, FakeAtspi.Component = WhereText, CoordType, CompApi",
  "def again(w, pid=99):",
  "    ask = {'op': 'selection_extents', 'pid': pid, 'frame': w.get('frame'), 'spans': w['spans']}",
  "    return hands.handle(ask)",
].join("\n");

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
          "print(hands.konsole_row_width(lambda: 110, len(grid)))",
          // A huge range reads only enough rows, and the answer is cut.
          "big = hands.konsole_selection(lambda i, j: 'abc\\n' * ((j - i) // 4 + 1), 0, 10**9, 0)",
          "print(len(big) <= hands.SELECTION_LIMIT, len(big) > 4000)",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["True", "True True", "110", "True True"]);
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
      "reads a huge Konsole selection in bounded calls and says it was cut",
      () => {
        const ran = python([
          "calls = []",
          "def text_at(i, j):",
          "    calls.append(j - i + 1)",
          "    return 'abc\\n' * ((j - i) // 4 + 1)",
          "text, cut = hands.konsole_selection_cut(text_at, 0, 1_000_000)",
          "print(len(calls) < 100, max(calls) <= hands.GRID_CHUNK, cut, len(text) <= 4001)",
          "calls.clear()",
          "text, cut = hands.konsole_selection_cut(lambda i, j: '\\n' * (j - i + 1), 0, 1_000_000, 0)",
          "print(cut, repr(text))",
          "calls.clear()",
          "hands.konsole_selection_cut(text_at, 0, 1_000_000, 110)",
          "print(len(calls) < 200, max(calls) <= 110)",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["True True True True", "True ''", "True True"]);
      },
      testLimit(20_000),
    );

    it(
      "gets the row width from geometry, or takes the loose path",
      () => {
        const ran = python([
          "print(hands.konsole_row_width(lambda: 110, 4400))",
          "def boom(): raise RuntimeError('no extents')",
          "print(hands.konsole_row_width(boom, 4400))",
          "print([hands.konsole_row_width(lambda v=v: v, 4400) for v in (0, -3, 1001, 4401, 97)])",
          // With the width, an intentional blank line stays; the loose path drops it.
          "W = 110",
          "rows = ['one', '', 'two']",
          "grid = ''.join(r + '\\n' * (W - len(r)) for r in rows)",
          "t = lambda i, j: grid[i:j + 1]",
          "print(repr(hands.konsole_selection(t, 0, 3 * W, hands.konsole_row_width(lambda: W, 3 * W))))",
          "print(repr(hands.konsole_selection(t, 0, 3 * W, hands.konsole_row_width(boom, 3 * W))))",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "110",
          "0",
          "[0, 0, 0, 0, 0]",
          String.raw`'one\n\ntwo'`,
          String.raw`'one\ntwo'`,
        ]);
      },
      testLimit(20_000),
    );

    it(
      "takes Konsole's selection end as its last selected cell, as Konsole copies it",
      () => {
        // Measured on Konsole 26.08 (Task 14): get_selection reported (118, 125) for a selection
        // Konsole itself copies as "ZEBRA_42", cells 118 to 125 inclusive.
        const ran = python([
          FAKE_BUS,
          "W = 20",
          "row = 'say ZEBRA_42 now'",
          "term = Node('terminal', ifaces=['Text'])",
          "term.texts = row + '\\n' * (W - len(row))",
          "class KonsoleText(TextApi):",
          "    @staticmethod",
          "    def get_text(n, i, j): return n.texts[i:j + 1]",
          "FakeAtspi.Text = KonsoleText",
          "frame = Node('frame', children=[term]); frame.active = True",
          "bus.apps = [App('konsole', frame)]",
          "term.selection = (4, 11)",
          "print(repr(hands.read_selection()['text']))",
          "term.selection = (4, 4)",
          "print(repr(hands.read_selection().get('text')))",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["'ZEBRA_42'", "'Z'"]);
      },
      testLimit(20_000),
    );

    it(
      "finds Konsole's row width from its cells' boxes, since it answers 0 for every point",
      () => {
        // Measured on Konsole 26.08 (Task 14): get_offset_at_point answers 0 wherever it is
        // asked, while get_character_extents puts offset 110 one row below offset 0.
        const ran = python([
          FAKE_BUS,
          "print(hands.konsole_first_offset_below(lambda i: (i // 110) * 15, 3080))",
          "print(hands.konsole_first_offset_below(lambda i: 0, 3080))",
          "print(hands.konsole_first_offset_below(lambda i: (i // 110) * 15, 1))",
          "W = 12",
          "rows = ['one', '', 'two']",
          "term = Node('terminal', ifaces=['Text'])",
          "term.texts = ''.join(r + '\\n' * (W - len(r)) for r in rows)",
          "class Box: pass",
          "class KonsoleText(TextApi):",
          "    @staticmethod",
          "    def get_text(n, i, j): return n.texts[i:j + 1]",
          "    @staticmethod",
          "    def get_character_extents(n, i, edge):",
          "        b = Box(); b.x, b.y, b.width, b.height = (i % W) * 8, (i // W) * 15, 8, 15",
          "        return b",
          "    @staticmethod",
          "    def get_offset_at_point(n, x, y, edge): return 0",
          "class CoordType: WINDOW = 1",
          "FakeAtspi.Text, FakeAtspi.CoordType = KonsoleText, CoordType",
          "print(hands._konsole_row_width(term))",
          "frame = Node('frame', children=[term]); frame.active = True",
          "bus.apps = [App('konsole', frame)]",
          "term.selection = (0, 2 * W + 2)",
          "print(repr(hands.read_selection()['text']))",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["110", "0", "0", "12", String.raw`'one\n\ntwo'`]);
      },
      testLimit(20_000),
    );

    it(
      "reads one object in a GTK or Qt program: the focused one, else only a lone selection",
      () => {
        // Measured in meld (Task 14): its source map mirrors the buffer, selection included,
        // so joining every selected object gave the text twice. The other pane can still hold
        // an old selection, so with nothing focused two different selections are refused (R72).
        const ran = python([
          FAKE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          "class TNode(Node):",
          "    focused = False",
          "    def contains(self, state): return self.focused if state == 2 else self.active",
          "def mk(text, sel):",
          "    n = TNode('text', ifaces=['Text']); n.texts, n.selection = text, sel",
          "    return n",
          "left = mk('    int zebra = 41;', (4, 7))",
          "right, mirror = mk('    int ZEBRA_42 = 42;', (8, 16)), mk('    int ZEBRA_42 = 42;', (8, 16))",
          "frame = Node('frame', children=[left, right, mirror]); frame.active = True",
          "class GtkApp(App):",
          "    def get_toolkit_name(self): return 'GTK'",
          "bus.apps = [GtkApp('org.gnome.Meld', frame)]",
          "right.focused = True",
          "r = hands.read_selection()",
          "print(r['toolkit'], repr(r['text']), r['start'], r['end'])",
          "right.focused = False",
          "print(hands.read_selection())",
          // A buffer and its map, alone: one selection, taken.
          "left.selection = None",
          "r = hands.read_selection()",
          "print(repr(r['text']), r['cut'])",
          // The same offsets over different text are two selections.
          "left.texts, left.selection = '    int other_1 = 42;', (8, 16)",
          "print(hands.read_selection())",
          // The focused object is his: with no selection in it, others' are not taken.
          "left.selection = None",
          "right.focused, right.selection = True, None",
          "print(hands.read_selection())",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "gtk 'ZEBRA_42' 8 16",
          "{'none': 'no-selection'}",
          "'ZEBRA_42' False",
          "{'none': 'no-selection'}",
          "{'none': 'no-selection'}",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "takes a meld selection of 2,001 to 4,000 characters whole, though its map repeats it",
      () => {
        // R72 (a): the walk summed the buffer and its map, so 2,100 characters looked cut.
        const ran = python([
          FAKE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          "class TNode(Node):",
          "    focused = False",
          "    def contains(self, state): return self.focused if state == 2 else self.active",
          "def mk(text, sel):",
          "    n = TNode('text', ifaces=['Text']); n.texts, n.selection = text, sel",
          "    return n",
          "class GtkApp(App):",
          "    def get_toolkit_name(self): return 'GTK'",
          "body = ''.join(chr(97 + i % 26) for i in range(3000))",
          "buf, mirror = mk(body, (0, 3000)), mk(body, (0, 3000))",
          "frame = Node('frame', children=[buf, mirror]); frame.active = True",
          "bus.apps = [GtkApp('org.gnome.Meld', frame)]",
          "buf.focused = True",
          "r = hands.read_selection()",
          "print(r['text'] == body, r['cut'])",
          "buf.focused = False",
          "r = hands.read_selection()",
          "print(r['text'] == body, r['cut'])",
          // Past the limit, the one read stops and says so.
          "buf.texts = mirror.texts = body * 2",
          "buf.selection = mirror.selection = (0, 6000)",
          "buf.focused = True",
          "r = hands.read_selection()",
          "print(len(r['text']) <= 4000, r['text'] == (body * 2)[:len(r['text'])], r['cut'])",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["True False", "True False", "True True True"]);
      },
      testLimit(20_000),
    );

    it(
      "takes the focused pane's selection though another pane holds a long old one",
      () => {
        // R72 (b): A was 2,100 characters in meld's left pane (and its map); he selects in the
        // right pane and presses again. The walk stopped on the sum before the right pane.
        const ran = python([
          FAKE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          "class TNode(Node):",
          "    focused = False",
          "    def contains(self, state): return self.focused if state == 2 else self.active",
          "reads = []",
          "class CountingText(TextApi):",
          "    @staticmethod",
          "    def get_text(n, i, j): reads.append(n); return n.texts[i:j]",
          "FakeAtspi.Text = CountingText",
          "def mk(text, sel):",
          "    n = TNode('text', ifaces=['Text']); n.texts, n.selection = text, sel",
          "    return n",
          "class GtkApp(App):",
          "    def get_toolkit_name(self): return 'GTK'",
          "left, leftmap = mk('L' * 2100, (0, 2100)), mk('L' * 2100, (0, 2100))",
          "right = mk('    int ZEBRA_42 = 42;', (8, 16)); right.focused = True",
          "frame = Node('frame', children=[left, leftmap, right]); frame.active = True",
          "bus.apps = [GtkApp('org.gnome.Meld', frame)]",
          "r = hands.read_selection()",
          "print(repr(r['text']), r['start'], r['end'], r['cut'])",
          // Only the chosen object's text was read.
          "print(reads == [right])",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["'ZEBRA_42' 8 16 False", "True"]);
      },
      testLimit(20_000),
    );

    it(
      "sets cut whenever a read stopped early",
      () => {
        const ran = python([
          "print(hands.join_pieces_cut([('paragraph', 'x' * 1000)] * 10)[1])",
          "print(hands.join_pieces_cut([('paragraph', 'short')]))",
          FAKE_BUS,
          "frame = Node('frame', children=[Node('filler') for _ in range(3000)])",
          "frame.children[0].children = []",
          "frame.active = True",
          "bus.apps = [App('Kate', frame)]",
          "r = hands.read_selection()",
          // The walk ran out of budget before finding a selection: nothing selected, but with
          // a selection in the first object the answer carries cut.
          "print(r)",
          "frame.children[0].selection = (0, 5); frame.children[0].texts = 'hello'",
          "frame.children[0].ifaces = ['Text']",
          "bus.apps = [App('Firefox', frame)]",
          "r = hands.read_selection()",
          "print(r['text'], r['cut'])",
          // A GTK or Qt program shows his selection in one object (R72). An unfinished walk
          // cannot show a lone unfocused selection is the only one, so it is refused; a
          // focused one is his, and its own read is whole.
          "bus.apps = [App('Kate', frame)]",
          "print(hands.read_selection())",
          "FakeAtspi.StateType.FOCUSED = 2",
          "frame.children[0].active = True",
          "r = hands.read_selection()",
          "print(r['text'], r['cut'])",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "True",
          "('short', False)",
          "{'none': 'no-selection'}",
          "hello True",
          "{'none': 'no-selection'}",
          "hello False",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "always answers: a program that vanishes mid-read is no-focus",
      () => {
        const ran = python([
          FAKE_BUS,
          "frame = Node('frame', children=[None, Node('t')])",
          "frame.active = True",
          "class Gone(App):",
          "    def get_name(self): raise RuntimeError('gone')",
          "bus.apps = [Gone('x', frame)]",
          "print(hands.handle({'op': 'read_selection'}))",
          "bus.apps = [App('Kate', frame)]",
          "print(hands.handle({'op': 'read_selection'}))",
          "bus.apps = [App('konsole', frame)]",
          "print(hands.handle({'op': 'read_selection'}))",
          "bus.apps = []",
          "print(hands.handle({'op': 'read_selection'}))",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "{'none': 'no-focus'}",
          "{'none': 'no-selection'}",
          "{'none': 'no-selection'}",
          "{'none': 'not-on-bus'}",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "reads a Chrome selection across objects in document order",
      () => {
        const ran = python([
          FAKE_BUS,
          "def mk(name, text): n = Node(name, ifaces=['Text']); n.texts = text; return n",
          "a, b, c = mk('paragraph', 'AAAA first'), mk('paragraph', 'BBBB middle'), mk('paragraph', 'CCCC last')",
          "o = mk('paragraph', 'other')",
          "doc = Node('document web', children=[o, a, b, c], ifaces=['Document'])",
          "length = lambda n: len(n.texts)",
          "text = lambda n, i, j: n.texts[i:j]",
          "role = lambda n: n.role",
          "state = {'exhausted': False}",
          "pieces, cut = hands.range_pieces(iter(doc.children), a, 5, c, 4, role, text, length)",
          "print(pieces, cut)",
          "pieces, cut = hands.range_pieces(iter(doc.children), b, 2, b, 6, role, text, length)",
          "print(pieces, cut)",
          "big = mk('paragraph', 'z' * 10000)",
          "pieces, cut = hands.range_pieces(iter([big, c]), big, 0, c, 4, role, text, length)",
          "print(len(pieces[0][1]) <= 4001, cut)",
          // The whole op, through Document.get_text_selections.
          "class Pick:",
          "    def __init__(s, so, sf, eo, ef): s.start_object, s.start_offset, s.end_object, s.end_offset = so, sf, eo, ef",
          "frame = Node('frame', children=[doc]); frame.active = True",
          "bus.apps = [App('Google Chrome', frame)]",
          "bus.picks = [Pick(a, 5, c, 4)]",
          "r = hands.read_selection()",
          "print(r['toolkit'], repr(r['text']), r['cut'])",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "[('paragraph', 'first'), ('paragraph', 'BBBB middle'), ('paragraph', 'CCCC')] False",
          "[('paragraph', 'BB m')] False",
          "True True",
          String.raw`chrome 'first\nBBBB middle\nCCCC' False`,
        ]);
      },
      testLimit(20_000),
    );

    it(
      "reads a text leaf Chrome already put in its parent's text once",
      () => {
        // Measured on Chrome 158 (Task 14), diff.html: each cell's text is inline in the cell
        // (no embedded link) and repeated by a "static" child; rows embed their cells.
        const ran = python([
          FAKE_BUS,
          "class PNode(Node):",
          "    parent = None",
          "    def get_parent(self): return self.parent",
          "def mk(role, text, children=(), links=None):",
          "    n = PNode(role, children=list(children), ifaces=['Text', 'Hypertext'])",
          "    n.texts, n.links = text, list(children) if links is None else links",
          "    for c in children: c.parent = n",
          "    return n",
          "def cell(text): return mk('section', text, [mk('static', text, links=[])], links=[])",
          "d, a = cell('-    int zebra = 41;'), cell('+    int ZEBRA_42 = 42;')",
          "row2 = mk('section', '\\ufffc\\ufffc', [cell('11'), d])",
          "row3 = mk('section', '\\ufffc\\ufffc', [cell('11'), a])",
          "doc = mk('document web', '\\ufffc', [mk('section', '\\ufffc\\ufffc', [row2, row3])])",
          "doc.ifaces.append('Document')",
          "class HyperApi:",
          "    @staticmethod",
          "    def get_n_links(n): return len(n.links)",
          "    @staticmethod",
          "    def get_link(n, i): return n.links[i]",
          "class LinkApi:",
          "    @staticmethod",
          "    def get_object(link, i): return link",
          "FakeAtspi.Hypertext, FakeAtspi.Hyperlink = HyperApi, LinkApi",
          "class Pick:",
          "    def __init__(s, so, sf, eo, ef): s.start_object, s.start_offset, s.end_object, s.end_offset = so, sf, eo, ef",
          "frame = Node('frame', children=[doc]); frame.active = True",
          "bus.apps = [App('Google Chrome', frame)]",
          "bus.picks = [Pick(d, 1, a, 22)]",
          "print(repr(hands.read_selection()['text']))",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          String.raw`'    int zebra = 41;\n11\n+    int ZEBRA_42 = 42'`,
        ]);
      },
      testLimit(20_000),
    );

    it(
      "reads each Chrome parent's links once, so a long list costs calls in step with its length",
      () => {
        // R73: telling whether a row embeds its cell searched the parent's links from the start
        // for every child, so a list of n rows cost about n * n / 2 round trips.
        const ran = python([
          FAKE_BUS,
          "from collections import Counter",
          "asked = Counter()",
          "class PNode(Node):",
          "    parent = None",
          "    def get_parent(self): return self.parent",
          "def mk(role, text, children=(), links=None):",
          "    n = PNode(role, children=list(children), ifaces=['Text', 'Hypertext'])",
          "    n.texts, n.links = text, list(children) if links is None else links",
          "    for c in children: c.parent = n",
          "    return n",
          "def cell(text): return mk('section', text, [mk('static', text, links=[])], links=[])",
          "class HyperApi:",
          "    @staticmethod",
          "    def get_n_links(n): asked[('n', id(n))] += 1; return len(n.links)",
          "    @staticmethod",
          "    def get_link(n, i): asked['link'] += 1; return n.links[i]",
          "class LinkApi:",
          "    @staticmethod",
          "    def get_object(link, i): return link",
          "FakeAtspi.Hypertext, FakeAtspi.Hyperlink = HyperApi, LinkApi",
          "class Pick:",
          "    def __init__(s, so, sf, eo, ef): s.start_object, s.start_offset, s.end_object, s.end_offset = so, sf, eo, ef",
          "for rows in (40, 80):",
          "    asked.clear()",
          "    body = [mk('section', '\\ufffc\\ufffc', [cell(str(i)), cell('code_%d;' % i)]) for i in range(rows)]",
          "    head = mk('heading', 'File header', links=[])",
          "    doc = mk('document web', '\\ufffc\\ufffc', [head, mk('section', '\\ufffc' * rows, body)])",
          "    doc.ifaces.append('Document')",
          "    frame = Node('frame', children=[doc]); frame.active = True",
          "    bus.apps = [App('Google Chrome', frame)]",
          "    bus.picks = [Pick(head, 0, body[-1].children[1], 5)]",
          "    text = hands.read_selection()['text'].split('\\n')",
          "    once = max(v for k, v in asked.items() if k != 'link') == 1",
          "    print(rows, len(text), text[-1], asked['link'] <= 3 * rows, once)",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["40 81 code_ True True", "80 161 code_ True True"]);
      },
      testLimit(20_000),
    );

    it(
      "says where a GTK or Qt selection is: the read object's path, a digest, and its box",
      () => {
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          "class TNode(Node):",
          "    focused = False",
          "    def contains(self, state): return self.focused if state == 2 else self.active",
          "def mk(text, sel):",
          "    n = TNode('text', ifaces=['Text']); n.texts, n.selection = text, sel",
          "    return n",
          "left = mk('    int zebra = 41;', (4, 7))",
          "right = mk('    int ZEBRA_42 = 42;', (8, 16)); right.focused = True",
          "right.box = lambda i, j: (40 + 8 * i, 300, 8 * (j - i), 18)",
          "pane = Node('panel', children=[left, right])",
          "frame = Node('frame', children=[pane]); frame.active = True",
          "class GtkApp(App):",
          "    def get_toolkit_name(self): return 'GTK'",
          "    def get_toolkit_version(self): return '3.24.43'",
          "app = GtkApp('org.gnome.Meld', frame)",
          "link(frame, app, 0)",
          "bus.apps = [app]",
          "r = hands.read_selection()",
          "w = r['where']",
          "print(w['spans'], w['box'])",
          // The digest is of the range the read used, and the text itself is not in the place.
          "print(w['digest'] == hands.spans_digest(['ZEBRA_42']), 'ZEBRA' in json.dumps(w))",
          "print(asked)",
          // GTK 4's positions are wrong on Wayland: the place is kept, its box is not claimed.
          "class Gtk4App(GtkApp):",
          "    def get_toolkit_version(self): return '4.16.2'",
          "bus.apps = [Gtk4App('org.gnome.Meld', frame)]; link(frame, bus.apps[0], 0)",
          "w4 = hands.read_selection()['where']",
          "print(w4['spans'] == w['spans'], w4['box'])",
          // A box with no area is not a box.
          "bus.apps = [app]; link(frame, app, 0)",
          "right.box = lambda i, j: (40, 300, 0, 18)",
          "print(hands.read_selection()['where']['box'])",
          // Scrolled out of view: its box lies outside the object's own, or the object is not on show.
          "right.box = lambda i, j: (40, -60, 64, 18)",
          "print(hands.read_selection()['where']['box'])",
          "right.box = lambda i, j: (40, 300, 64, 18)",
          "right.showing = False",
          "print(hands.read_selection()['where']['box'])",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "[{'path': [0, 0, 1], 'start': 8, 'end': 16}] {'x': 104, 'y': 300, 'width': 64, 'height': 18}",
          "True False",
          "[(8, 16)]",
          "True None",
          "None",
          "None",
          "None",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "finds the selection again by pid and path, and reads its digest and box now",
      () => {
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          "class TNode(Node):",
          "    focused = True",
          "    def contains(self, state): return self.focused if state == 2 else self.active",
          "right = TNode('text', ifaces=['Text'])",
          "right.texts, right.selection = '    int ZEBRA_42 = 42;', (8, 16)",
          "right.box = lambda i, j: (40 + 8 * i, 300, 8 * (j - i), 18)",
          "left = Node('label')",
          "pane = Node('panel', children=[left, right])",
          "frame = Node('frame', children=[pane]); frame.active = True",
          "app = App('kwrite', frame); link(frame, app, 0)",
          // Another program first, with another pid: the place is looked for in its own program.
          "class OtherApp(App):",
          "    def get_process_id(self): return 5",
          "bus.apps = [OtherApp('other', Node('frame')), app]",
          "w = hands.read_selection()['where']",
          // It only reads: the switch is never turned on (FAKE_BUS's _switch_on raises).
          "e = again(w)",
          "print(e == {'digest': w['digest'], 'box': w['box']}, 'ZEBRA' in json.dumps(e))",
          // The same offsets now hold other text: another digest.
          "right.texts = '    int ZEBRA_43 = 43;'",
          "print(again(w)['digest'] == w['digest'])",
          "right.texts = '    int ZEBRA_42 = 42;'",
          // The object moved in its parent, the path leads nowhere, or no program has that pid.
          "pane.children = [right]; link(frame, app, 0)",
          "print(again(w))",
          "pane.children = []",
          "print(again(w))",
          "pane.children = [left, right]; link(frame, app, 0)",
          "print(again(w, 7))",
          // A place that is not one is not looked for.
          "bad = [[{'path': [-1], 'start': 0, 'end': 1}], [{'path': [0], 'start': 5, 'end': 1}],",
          "       [], 'x', [{'path': [True], 'start': 0, 'end': 1}]]",
          "print([hands.selection_extents(99, w['frame'], b) for b in bad] == [{'none': 'gone'}] * 5)",
          "hands.HAVE_GI = False",
          "print(again(w))",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "True False",
          "False",
          "{'none': 'gone'}",
          "{'none': 'gone'}",
          "{'none': 'gone'}",
          "True",
          "{'none': 'not-on-bus'}",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "places Konsole's range from the terminal's corner, with its inclusive end",
      () => {
        // Measured on Konsole 26.08 (Task 14): its cells' boxes start at the terminal's own
        // corner, and get_selection's end is the last selected cell.
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          "W = 20",
          "row = 'say ZEBRA_42 now'",
          "term = Node('terminal', ifaces=['Text'])",
          "term.texts = row + '\\n' * (W - len(row))",
          "term.corner = (0, 40)",
          // Qt unions the cells from start up to and including the end it is given.
          "term.box = lambda i, j: (8 * i, 0, 8 * (j - i + 1), 15)",
          "class KonsoleText(WhereText):",
          "    @staticmethod",
          "    def get_text(n, i, j): return n.texts[i:j + 1]",
          "FakeAtspi.Text = KonsoleText",
          "frame = Node('frame', children=[term]); frame.active = True",
          "app = App('konsole', frame); link(frame, app, 0)",
          "bus.apps = [app]",
          "term.selection = (4, 11)",
          "r = hands.read_selection()",
          "w = r['where']",
          "print(repr(r['text']), w['spans'], w['box'])",
          "print(w['digest'] == hands.spans_digest(['ZEBRA_42']), asked)",
          "e = again(w)",
          "print(e == {'digest': w['digest'], 'box': w['box']})",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "'ZEBRA_42' [{'path': [0, 0], 'start': 4, 'end': 11}] {'x': 32, 'y': 40, 'width': 64, 'height': 15}",
          "True [(4, 11)]",
          "True",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "says where a Chrome selection across objects is, object by object, and none for a cut read",
      () => {
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          "def mk(name, text, y):",
          "    n = Node(name, ifaces=['Text']); n.texts = text",
          "    n.box = lambda i, j: (10 + 8 * i, y, 8 * (j - i), 18)",
          "    return n",
          "a, b, c = mk('paragraph', 'AAAA first', 100), mk('paragraph', 'BBBB middle', 120), mk('paragraph', 'CCCC last', 140)",
          "o = mk('paragraph', 'other', 80)",
          "doc = Node('document web', children=[o, a, b, c], ifaces=['Document'])",
          "class Pick:",
          "    def __init__(s, so, sf, eo, ef): s.start_object, s.start_offset, s.end_object, s.end_offset = so, sf, eo, ef",
          "frame = Node('frame', children=[doc]); frame.active = True",
          "app = App('Google Chrome', frame); link(frame, app, 0)",
          "bus.apps = [app]",
          "bus.picks = [Pick(a, 5, c, 4)]",
          "r = hands.read_selection()",
          "w = r['where']",
          "print(repr(r['text']), r['cut'])",
          "print(w['spans'])",
          "print(w['box'])",
          "print(w['digest'] == hands.spans_digest(['first', 'BBBB middle', 'CCCC']))",
          "print(again(w) == {'digest': w['digest'], 'box': w['box']})",
          // A read cut short does not cover the selection: no place is claimed for it.
          "big = mk('paragraph', 'z' * 10000, 160)",
          "doc.children = [big, c]; link(frame, app, 0)",
          "bus.picks = [Pick(big, 0, c, 4)]",
          "r = hands.read_selection()",
          "print(r['cut'], 'where' in r)",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          String.raw`'first\nBBBB middle\nCCCC' False`,
          "[{'path': [0, 0, 1], 'start': 5, 'end': 10}, {'path': [0, 0, 2], 'start': 0, 'end': 11}, {'path': [0, 0, 3], 'start': 0, 'end': 4}]",
          "{'x': 10, 'y': 100, 'width': 88, 'height': 58}",
          "True",
          "True",
          "True False",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "claims no box for a range scrolled behind another part of its own window",
      () => {
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          "class Pre(Node):",
          "    def contains(self, state): return state == 2",
          // A long log in a browser's page. The page is drawn from y = 110, under the toolbar.
          "pre = Pre('section', ifaces=['Text', 'Component'])",
          "pre.texts, pre.selection = 'x' * 50 + 'WARNING: zebra' + 'y' * 50, (50, 64)",
          "pre.size = (900, 8000)",
          "def scroll(by):",
          "    pre.corner = (0, 110 - by)",
          "    pre.box = lambda i, j: (20, 400 - by, 112, 18)",
          "doc = Node('document web', children=[pre], ifaces=['Component'])",
          "doc.corner, doc.size = (0, 110), (900, 490)",
          // Two that say nothing of what is on show: no Component interface, and no area.
          "plain = Node('panel', children=[doc]); plain.size = (5, 5)",
          "empty = Node('panel', children=[plain], ifaces=['Component']); empty.size = (0, 0)",
          "frame = Node('frame', children=[empty], ifaces=['Component']); frame.active = True",
          "app = App('some editor', frame); link(frame, app, 0)",
          "bus.apps = [app]",
          "scroll(0)",
          "w = hands.read_selection()['where']",
          "print(w['box'])",
          "print(again(w)['box'] == w['box'])",
          // Scrolled a little, still on the page: its box moved with it.
          "scroll(200)",
          "print(again(w)['box'])",
          // Scrolled on: the object is still on show and holds the range, now under the toolbar.
          "scroll(350)",
          "e = again(w)",
          "print(e['digest'] == w['digest'], e['box'])",
          // Half cut by the page's top edge is cut.
          "scroll(300)",
          "print(again(w)['box'])",
          // In view, but one of the objects above it cannot be asked.
          "scroll(0)",
          "real = CompApi.get_extents",
          "def fails(n, edge):",
          "    if n is doc: raise OSError('no answer')",
          "    return real(n, edge)",
          "CompApi.get_extents = staticmethod(fails)",
          "e = again(w)",
          "print(e.get('digest') == w['digest'], e.get('box'))",
          // The window's frame counts too, as the topmost of them.
          "CompApi.get_extents = staticmethod(real)",
          "frame.size = (900, 405)",
          "print(again(w)['box'])",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "{'x': 20, 'y': 400, 'width': 112, 'height': 18}",
          "True",
          "{'x': 20, 'y': 200, 'width': 112, 'height': 18}",
          "True None",
          "None",
          "True None",
          "None",
        ]);
      },
      testLimit(20_000),
    );

    it(
      "asks an object afresh whether it is on show, not what the bindings kept of it",
      () => {
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          // As libatspi may: what was read once is answered again until the object is cleared.
          "class Kept(Node):",
          "    kept = None",
          "    def clear_cache_single(self): self.kept = None",
          "    def contains(self, state): return state == 2",
          "    def get_state_set(self):",
          "        if self.kept is None:",
          "            self.kept = Node.get_state_set(self); self.kept.showing = self.showing",
          "        return self.kept",
          "States.contains = lambda s, state: getattr(s, 'showing', s.n.showing) if state == 3 else s.n.contains(state)",
          "FakeAtspi.StateType.FOCUSED = 2",
          "text = Kept('text', ifaces=['Text'])",
          "text.texts, text.selection = 'int ZEBRA_42;', (4, 12)",
          "text.box = lambda i, j: (40, 300, 64, 18)",
          "frame = Node('frame', children=[text]); frame.active = True",
          "app = App('some editor', frame); link(frame, app, 0)",
          "bus.apps = [app]",
          "w = hands.read_selection()['where']",
          "print(again(w)['box'] == w['box'], w['box'] is None)",
          // He turns to another tab: the text is there, and no longer on show.
          "text.showing = False",
          "print(again(w)['box'])",
        ]);
        expect(ran.lines, ran.stderr).toEqual(["True False", "None"]);
      },
      testLimit(20_000),
    );

    it(
      "keeps no place for text that changed while it was being read",
      () => {
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          // Right after the read that is kept, the program writes something else there.
          "class Moving(WhereText):",
          "    then = None",
          "    @staticmethod",
          "    def get_text(n, i, j):",
          "        out = WhereText.get_text(n, i, j)",
          "        if Moving.then: n.texts, Moving.then = Moving.then, None",
          "        return out",
          "FakeAtspi.Text = Moving",
          "class Log(Node):",
          "    def contains(self, state): return state == 2",
          "log = Log('text', ifaces=['Text'])",
          "log.texts, log.selection = 'WARNING: zebra', (0, 14)",
          "log.box = lambda i, j: (40, 300, 64, 18)",
          "frame = Node('frame', children=[log]); frame.active = True",
          "app = App('some editor', frame); link(frame, app, 0)",
          "bus.apps = [app]",
          "print('where' in hands.read_selection())",
          "Moving.then = 'another line..'",
          "r = hands.read_selection()",
          "print(r['text'], 'where' in r)",
          // The same in Konsole, whose rows are put together from its grid.
          "class KonsoleText(Moving):",
          "    @staticmethod",
          "    def get_text(n, i, j): return Moving.get_text(n, i, j + 1)",
          "FakeAtspi.Text = KonsoleText",
          "app.name = 'konsole'",
          "def grid(*rows): return ''.join(row + '\\n' * (20 - len(row)) for row in rows)",
          "log.texts, log.selection = grid('one zebra', 'two'), (4, 22)",
          "r = hands.read_selection()",
          "print(repr(r['text']), 'where' in r)",
          "Moving.then = grid('one zebra', 'owt')",
          "r = hands.read_selection()",
          "print(repr(r['text']), 'where' in r)",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "True",
          "WARNING: zebra False",
          String.raw`'zebra\ntwo' True`,
          String.raw`'zebra\ntwo' False`,
        ]);
      },
      testLimit(20_000),
    );

    it(
      "reads no text from another window the path now leads into",
      () => {
        const ran = python([
          FAKE_BUS,
          WHERE_BUS,
          "FakeAtspi.StateType.FOCUSED = 2",
          "read = []",
          "class Counted(WhereText):",
          "    @staticmethod",
          "    def get_text(n, i, j): read.append(n.name); return WhereText.get_text(n, i, j)",
          "FakeAtspi.Text = Counted",
          "class Pad(Node):",
          "    def contains(self, state): return state == 2",
          // Three windows of one program, all maximized: the same size, and built the same way.
          "def window(name):",
          "    pad = Pad('text', ifaces=['Text']); pad.name, pad.texts = name, 'WARNING: zebra'",
          "    pad.box = lambda i, j: (40, 300, 64, 18)",
          "    return Node('frame', children=[pad], ifaces=['Component'])",
          "first, marked, other = window('first'), window('marked'), window('other')",
          "marked.active, marked.children[0].selection = True, (0, 7)",
          "class Many(App):",
          "    def get_child_count(self): return len(self.frame)",
          "    def get_child_at_index(self, i): return self.frame[i]",
          "app = Many('some editor', [first, marked, other])",
          "def relink(): [link(one, app, i) for i, one in enumerate(app.frame)]",
          "relink(); bus.apps = [app]",
          "w = hands.read_selection()['where']",
          "print(w['spans'], again(w)['box'] == w['box'])",
          // The first one closes: the path's first step is now the third window.
          "app.frame = [marked, other]; relink(); read.clear()",
          "print(again(w), read)",
          // A request that names no window reads nothing either.
          "app.frame = [first, marked, other]; relink()",
          "print(again({'spans': w['spans']}), read)",
        ]);
        expect(ran.lines, ran.stderr).toEqual([
          "[{'path': [1, 0], 'start': 0, 'end': 7}] True",
          "{'none': 'gone'} []",
          "{'none': 'gone'} []",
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
