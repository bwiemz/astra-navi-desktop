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
