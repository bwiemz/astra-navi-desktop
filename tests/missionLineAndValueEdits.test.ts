import { describe, expect, it } from "vitest";
import { decomposeNaturalLanguageGoal } from "../src/core/goalMissionDecomposer.ts";
import { decodeTextFile } from "../src/core/editableText.ts";
import { computeSurgicalDiffSummary } from "../src/core/missionDiff.ts";
import { cannotDoReason } from "../src/core/durableHtnApproval.ts";
import { goalOnFile as result } from "./helpers/missionGoalText.ts";

describe("setting a value", () => {
  it.each([
    ["Set port to 9000 on line 2 of config.ini", "config.ini", "[server]\nport = 8080\n", "[server]\nport = 9000\n"],
    ["Set port to 9000 in config.ini", "config.ini", "[server]\nport = 8080 ; main\nreport = 8080\n", "[server]\nport = 9000 ; main\nreport = 8080\n"],
    ["Set PORT=9000 in app.env", "app.env", "#PORT=1\nPORT=8080 # main\n", "#PORT=1\nPORT=9000 # main\n"],
    ["Set port to 9000 in app.yml", "app.yml", "server:\n  port: 8080\n", "server:\n  port: 9000\n"],
    ["Set port to 9000 in app.json", "app.json", '{\n  "port": 8080,\n  "x": 1\n}\n', '{\n  "port": 9000,\n  "x": 1\n}\n'],
    ["Set name to beta in app.toml", "app.toml", 'name = "alpha"\n', 'name = "beta"\n'],
    ["Set the value to 60 on line 2 of config.ini", "config.ini", "[s]\ntimeout=30\n", "[s]\ntimeout=60\n"],
    ["Change version to 2.0.0 on line 3 of package.json", "package.json", '{\n "name": "x",\n "version": "1.0.0"\n}\n', '{\n "name": "x",\n "version": "2.0.0"\n}\n'],
    ["Change timeout from 30 to 60 in config.ini", "config.ini", "timeout=30\nretry=30\n", "timeout=60\nretry=30\n"],
    // The setting is named beside its old value: only the value changes.
    ["Change timeout: 30 to 60 in config.yml", "config.yml", "port: 3000\ntimeout: 30\nretry: 30\n", "port: 3000\ntimeout: 60\nretry: 30\n"],
    ["Change timeout: 30 -> 60 in config.yml", "config.yml", "timeout: 30\nat: 12:30\nretry: 30\n", "timeout: 60\nat: 12:30\nretry: 30\n"],
    ["Change retries: 3 -> 5 in config.yml", "config.yml", "retries: 3\nport: 3\n", "retries: 5\nport: 3\n"],
    ["Change LOG_LEVEL=info to debug in app.ini", "app.ini", "[log]\nLOG_LEVEL=info\n", "[log]\nLOG_LEVEL=debug\n"],
    ["Replace DEBUG=false with true in app.env", "app.env", "DEBUG=false\nA=false\n", "DEBUG=true\nA=false\n"],
    ["Change MAX=3 to 5 in app.env", "app.env", "MAX_A=3\nMAX=3\n", "MAX_A=3\nMAX=5\n"],
    ["Change const RATE = 1 to 2 in math.ts", "math.ts", "export const RATE = 1;\nconst B = 1;\n", "export const RATE = 2;\nconst B = 1;\n"],
    ["Change if a == 1 to 2 in calc.py", "calc.py", "if a == 1:\n  b = 1\n", "if a == 2:\n  b = 1\n"],
    ["Change version: 1.0.0 to 1.1.0 in app.yml", "app.yml", "version:   1.0.0\nneeds: 1.0.0\n", "version:   1.1.0\nneeds: 1.0.0\n"],
    ["Change image: node:20 to node:22 in app.yml", "app.yml", "image: node:20\n", "image: node:22\n"],
    ["Change localhost:3000 to 8080 in app.yml", "app.yml", "host: localhost:3000\nport: 3000\n", "host: localhost:8080\nport: 3000\n"],
    // What names the setting on both sides, or is an address, is taken as it is written.
    ["Change timeout: 30 to wait: 60 in config.yml", "config.yml", "timeout: 30\n", "wait: 60\n"],
    ["Change LOG=info to LOG=debug in app.ini", "app.ini", "LOG=info\n", "LOG=debug\n"],
    ["Change http://a.example/x to http://b.example/y in app.yml", "app.yml", "url: http://a.example/x\n", "url: http://b.example/y\n"],
  ])("%s", (goal, file, before, after) => {
    expect(result(goal, file, before)).toBe(after);
  });

  it.each([
    ["a setting that is not there", "Set port to 9000 in config.ini", "config.ini", "host = a\n"],
    ["a setting on another line", "Set port to 9000 on line 1 of config.ini", "config.ini", "host = a\nport = 8080\n"],
    ["a setting in two sections", "Set port to 9000 in config.ini", "config.ini", "[a]\nport=1\n[b]\nport=2\n"],
    ["a value that is only part of a longer one", "Change timeout from 30 to 60 in config.ini", "config.ini", "timeout=300\n"],
    ["two settings of which one is not there", "Set port to 9000 and host to example.com in config.ini", "config.ini", "port=1\n"],
  ])("refuses %s", (_what, goal, file, before) => {
    expect(result(goal, file, before)).toMatch(/^REFUSED \S/);
  });

  it("keeps a new text that only reads like a second change when it is in quotes", () => {
    expect(result('Set greeting to "hello and welcome to paris" in a.ini', "a.ini", "greeting=hi\n")).toBe("greeting=hello and welcome to paris\n");
    expect(result("Set title to Salt and Pepper in a.ini", "a.ini", "title=x\n")).toBe("title=Salt and Pepper\n");
  });

  it("takes a list for one setting, and says why it can't be set", () => {
    const list = '{\n  "tags": ["a", "b"]\n}\n';
    expect(result("Set tags to c in a.json", "a.json", list)).toMatch(/^REFUSED "tags" on line 2 of "a\.json" holds more than one value/);
    expect(result('Replace "b" with "c" in a.json', "a.json", list)).toBe(list.replace("b", "c"));
  });

  it("writes a word that older YAML readers take for true or false as a text, unless the value is a switch", () => {
    expect(result("Set country to NO in a.yml", "a.yml", "country: DE\n")).toBe('country: "NO"\n');
    expect(result("Set debug to off in a.yml", "a.yml", "debug: yes\n")).toBe("debug: off\n");
    expect(result("Set debug to true in a.yml", "a.yml", "debug: auto\n")).toBe("debug: true\n");
    expect(result("Set debug to on in a.yml", "a.yml", "debug:\n")).toBe("debug: on\n");
  });
});

describe("which lines an edit is about", () => {
  const five = "foo\nfoo\nfoo\nfoo\nfoo\n";
  const on = (...lines: number[]): string => [1, 2, 3, 4, 5].map((n) => (lines.includes(n) ? "bar\n" : "foo\n")).join("");

  it.each([
    ["on line 2 of demo.txt", on(2)],
    ["on lines 2-4 of demo.txt", on(2, 3, 4)],
    ["on line 3-5 of demo.txt", on(3, 4, 5)],
    ["on lines 2 and 4 of demo.txt", on(2, 4)],
    ["on lines 2, 4 of demo.txt", on(2, 4)],
    ["on the second line of demo.txt", on(2)],
    ["on line two of demo.txt", on(2)],
    ["from line 2 to line 4 in demo.txt", on(2, 3, 4)],
    ["between lines 2 and 4 of demo.txt", on(2, 3, 4)],
    ["at demo.txt:3", on(3)],
    ["in demo.txt but only on line 2", on(2)],
    ["in demo.txt", on(1, 2, 3, 4, 5)],
  ])("Replace foo with bar %s", (place, after) => {
    expect(result(`Replace foo with bar ${place}`, "demo.txt", five)).toBe(after);
  });

  it.each([
    "in demo.txt and leave line 3 alone",
    "in demo.txt. Leave line 3 alone.",
    "in demo.txt but leave line 3 as it is",
    "in demo.txt, but not on line 3",
    "in demo.txt except line 3",
    "in demo.txt, skip line 3",
    "in demo.txt and don't change line 3",
    "in demo.txt without touching line 3",
    "in demo.txt but keep line 3 unchanged",
  ])("never edits a line the goal protects: Replace foo with bar %s", (place) => {
    expect(result(`Replace foo with bar ${place}`, "demo.txt", five)).toBe(on(1, 2, 4, 5));
  });

  it.each(["above line 3 in demo.txt", "after line 2 in demo.txt", "on the last line of demo.txt", "on the other lines of demo.txt", "in demo.txt but only in the header", "in demo.txt if it is long", "on line 9 of demo.txt"])(
    "refuses a place it does not understand: Replace foo with bar %s",
    (place) => {
      expect(result(`Replace foo with bar ${place}`, "demo.txt", five)).toMatch(/^REFUSED \S/);
    },
  );

  it("does not take a line number inside quotes, or the words 'other lines', for a target", () => {
    expect(result('Replace "line 2" with "line two" in demo.txt', "demo.txt", "a\nline 2\nline 2\n")).toBe("a\nline two\nline two\n");
    expect(result("Change MODE=a to MODE=b in demo.txt preserving all other lines", "demo.txt", "MODE=a\nx\n")).toBe("MODE=b\nx\n");
  });

  it("replaces every match on the line, or only the first one where that is asked for", () => {
    const text = "foo\nfoo and foo\n";
    expect(result("Replace foo with bar on line 2 of demo.txt", "demo.txt", text)).toBe("foo\nbar and bar\n");
    expect(result('Replace the first "foo" with "bar" on line 2 of demo.txt', "demo.txt", text)).toBe("foo\nbar and foo\n");
    expect(result('Replace "foo" with "bar" only once in demo.txt', "demo.txt", text)).toBe("bar\nfoo and foo\n");
    expect(result("Replace foo with bar once in demo.txt", "demo.txt", text)).toBe("bar\nfoo and foo\n");
    expect(result("Replace foo with bar in demo.txt, the first match only", "demo.txt", text)).toBe("bar\nfoo and foo\n");
  });

  it("asks where the first match is not clearly what is meant", () => {
    const text = "foo\nfoo and foo\n";
    expect(result('Replace the last "foo" with "bar" in demo.txt', "demo.txt", text)).toMatch(/^REFUSED .*only the first one/);
    expect(result("Replace foo with do it at once in demo.txt", "demo.txt", text)).toMatch(/^REFUSED .*whether "it at once" belongs to the new text/);
    expect(result("Set greeting to hello once in a.ini", "a.ini", "greeting=hi\n")).toMatch(/^REFUSED .*put the value in quotes/);
    expect(result('Replace "foo" with "bar" once on each line of demo.txt', "demo.txt", text)).toMatch(/^REFUSED \S/);
    expect(result("Replace foo with exactly once in demo.txt", "demo.txt", text)).toMatch(/^REFUSED .*"exactly once"/);
    expect(result("Replace foo with bar in demo.txt, except the first one", "demo.txt", text)).toMatch(/^REFUSED .*except the first one/);
  });
});

describe("words around an edit", () => {
  const edits = (goal: string): unknown[] => decomposeNaturalLanguageGoal({ goal }).nodes.filter((n) => n.capability === "CodeAct").map((n) => (n.scopedInputs?.["edits"] as unknown[])[0]);
  const question = (goal: string): string | undefined => decomposeNaturalLanguageGoal({ goal }).nodes.map((n) => cannotDoReason(n.scopedInputs ?? {})).find((reason) => reason !== null) ?? undefined;

  it.each(["please", "for the release", "and make sure nothing else changes"])("never become part of the new text: %s", (words) => {
    expect(edits(`Replace foo with bar in a.txt ${words}`)).toEqual([expect.objectContaining({ find: "foo", replace: "bar" })]);
    expect(edits(`Append END to a.txt ${words}`)).toEqual([expect.objectContaining({ op: "append", content: "END" })]);
  });

  it("are quoted in a question when they ask for something that no step does, and only then", () => {
    expect(question("Replace foo with bar in a.txt and book a flight")).toContain('"book a flight"');
    expect(question('Append "x" to a.txt and keep a backup')).toContain('"keep a backup"');
    for (const words of ["please", "and verify it", "and keep the comments", "without changing anything else"]) {
      expect(question(`Replace foo with bar in a.txt ${words}`), words).toBeUndefined();
    }
  });

  it("are a step of their own when they are one", () => {
    const steps = decomposeNaturalLanguageGoal({ goal: 'Append "x" to log.txt and email the team' }).nodes.map((n) => n.capability);
    expect(steps).toEqual(["CodeAct", "ui_verify", "build_fix"]);
    // "email" as a field to report on sends nothing.
    const report = decomposeNaturalLanguageGoal({ goal: "Create report.md with the name and email from users.json" }).nodes;
    expect(report.some((n) => n.scopedInputs?.["phase"] === "external_submit")).toBe(false);
  });
});

describe("bytes an edit does not name", () => {
  it.each([
    ["CRLF", "a\r\nb\r\nc\r\n", "a\r\nz\r\nc\r\n"],
    ["lone CR", "a\rb\rc\r", "a\rz\rc\r"],
    ["CR CR LF", "a\r\r\nb\r\r\nc\r\r\n", "a\r\r\nz\r\r\nc\r\r\n"],
    ["no line end at the end", "a\nb", "a\nz"],
    ["a progress bar", "10%\r50%\r\nb\n", "10%\r50%\r\nz\n"],
  ])("are kept: %s", (_what, before, after) => {
    expect(result("Replace b with z on line 2 of a.txt", "a.txt", before)).toBe(after);
  });

  it("are not guessed at: a file that is not UTF-8 is refused, one that is goes through", () => {
    expect(decodeTextFile(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), "a.txt").ok).toBe(false);
    expect(decodeTextFile(Buffer.from("café 日本\n", "utf8"), "a.txt")).toMatchObject({ ok: true, text: "café 日本\n" });
  });
});

describe("the diff on a card", () => {
  it("shows both sides of a change in a file that is one long line", () => {
    const long = `{${Array.from({ length: 900 }, (_, i) => `"k${i}":${i}`).join(",")},"mode":"debug"}`;
    const diff = computeSurgicalDiffSummary(long, long.replace("debug", "prod"), "min.json").unifiedDiff;
    expect(diff).toMatch(/^-.*debug/m);
    expect(diff).toMatch(/^\+.*prod/m);
    expect(diff.length).toBeLessThan(9_000);
  });

  it("makes characters visible that would turn the text around", () => {
    expect(computeSurgicalDiffSummary("foo\n", "a\u202Egpj.exe\n", "a.txt").unifiedDiff).toContain("<U+202E>");
    expect(computeSurgicalDiffSummary("foo\n", "日本 café\n", "a.txt").unifiedDiff).toContain("+日本 café");
  });
});
