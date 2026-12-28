import { describe, expect, it } from "vitest";
import { applySurgicalEditToText } from "../src/core/missionSurgicalEdits.ts";
import { readSettings } from "../src/core/settingsText.ts";
import { goalOnFile } from "./helpers/missionGoalText.ts";

describe("setting a value in code, scripts, styles and markup", () => {
  it.each([
    ["Set port to 9000 on line 3 of app.py", "app.py", "app = Flask(__name__)\n\napp.run(port=8080, debug=True)\n", "app = Flask(__name__)\n\napp.run(port=9000, debug=True)\n"],
    ["Change port to 9000 in app.py", "app.py", "app.run(port=8080, debug=True)\n", "app.run(port=9000, debug=True)\n"],
    ["Set port to 9000 in app.py", "app.py", 'def serve(port: int = 8080, host="x"):\n    pass\n', 'def serve(port: int = 9000, host="x"):\n    pass\n'],
    ["Set timeout to 60 in app.py", "app.py", "timeout: int = 30\n", "timeout: int = 60\n"],
    ["Set debug to false in app.py", "app.py", "debug = True  # on\n", "debug = False  # on\n"],
    ["Set retries to 5 in src/config.ts", "src/config.ts", 'export const retries: number = 3;\nexport const host = "a";\n', 'export const retries: number = 5;\nexport const host = "a";\n'],
    ["Set port to 9000 in server.js", "server.js", 'app.listen({ port: 8080, host: "0.0.0.0" });\n', 'app.listen({ port: 9000, host: "0.0.0.0" });\n'],
    ["Set host to example.com in server.js", "server.js", "app.listen({ port: 8080, host: '0.0.0.0' });\n", "app.listen({ port: 8080, host: 'example.com' });\n"],
    ["Set port to 9000 in Program.cs", "Program.cs", 'int port = 8080; string host = "x";\n', 'int port = 9000; string host = "x";\n'],
    ["Set PORT to 9000 in start.sh", "start.sh", "#!/bin/sh\nPORT=8080 node server.js --verbose\n", "#!/bin/sh\nPORT=9000 node server.js --verbose\n"],
    ["Set PORT to 9000 in run.sh", "run.sh", "docker run -e PORT=8080 -p 8080:8080 image\n", "docker run -e PORT=9000 -p 8080:8080 image\n"],
    ["Set NAME to \"other app\" in run.bat", "run.bat", "set NAME=my app\r\nnode x\r\n", "set NAME=other app\r\nnode x\r\n"],
    ["Set max to 20 on line 1 of a.html", "a.html", '<input max="10" value="5">\n', '<input max="20" value="5">\n'],
    ["Set version to 2 in app.xml", "app.xml", '<app version="1" name="x">\n</app>\n', '<app version="2" name="x">\n</app>\n'],
    ["Set port to 9000 in a.html", "a.html", '<p class="port">port</p>\n<script>const port = 8080; run();</script>\n', '<p class="port">port</p>\n<script>const port = 9000; run();</script>\n'],
    ["Set width to 200px in a.css", "a.css", ".a { width: 100px; color: red; }\n", ".a { width: 200px; color: red; }\n"],
    ["Set PORT to 9000 in a.h", "a.h", "#define PORT 8080\n", "#define PORT 9000\n"],
    ["Set port to 9000 in half.json", "half.json", '{"port": 8080, "host": "x"\n', '{"port": 9000, "host": "x"\n'],
  ])("%s", (goal, file, before, after) => {
    expect(goalOnFile(goal, file, before)).toBe(after);
  });

  it.each([
    ["a calculation", "server.js", "const port = process.env.PORT || 8080;\n"],
    ["a value put together by a shell", "start.sh", "port=${PORT:-8080} node x\n"],
    ["an object", "server.js", "const port = { a: 1 };\n"],
    ["a declaration without a value", "types.ts", "interface A { port: number; }\n"],
    ["a name in a comment", "app.py", "# port = 8080\nx = 1\n"],
    ["a name inside a longer text", "app.py", 'x = "port = 8080"\n'],
    ["two values of that name", "app.py", "a(port=1)\nb(port=2)\n"],
    ["several settings on one line of a note", "notes.txt", "port: 80, host: x\n"],
  ])("refuses %s and says why", (_what, file, before) => {
    expect(goalOnFile(`Set port to 9000 in ${file}`, file, before)).toMatch(/^REFUSED .*port.*(?:left untouched|Nothing)/);
  });

  it("finds every value of a line, each with its own end", () => {
    const names = (file: string, text: string): string[] => readSettings(text, file).map((s) => `${s.path.join(".")}=${s.kind === "value" ? "" : `${s.kind}:`}${s.value}`);
    expect(names("a.js", 'f({ a: 1, b: { c: "x;y" }, d: g(1, 2) }); let e = `t`; // z = 3\n')).toEqual(["a=1", 'b=list:{ c: "x;y" }', "c=x;y", "d=expression:g(1, 2)", "e=t"]);
    expect(names("a.py", 'd = {"k": 1}\nif a == b: c = 2\n"""\nx = 1\n"""\n')).toEqual(['d=list:{"k": 1}', "k=1", "c=2"]);
    expect(names("a.css", "a:hover { color: red }\n@media (max-width: 9px) {}\n")).toEqual(["color=red", "max-width=9px"]);
  });

  it("writes a text so that it stays one", () => {
    const set = (file: string, before: string, value: string): string => {
      const done = applySurgicalEditToText(before, { op: "set_value", relativePath: file, key: "a", value });
      return done.ok ? done.nextContent : done.error;
    };
    expect(set("x.html", '<b a="1" c>', 'say "hi" & <go>')).toBe('<b a="say &quot;hi&quot; &amp; &lt;go>" c>');
    expect(set("x.js", "a = 'x';", "it's")).toBe("a = 'it\\'s';");
    expect(set("x.sh", "a=1 run", "two words")).toBe("a='two words' run");
    expect(set("x.css", "b{a: 1; c: 2}", "1; } x {")).toMatch(/do not know how to write/);
    expect(set("x.js", "a = 1;", "two words")).toMatch(/do not know how to write/);
  });
});

describe("the headings of a settings file", () => {
  const paths = (text: string): string[] => readSettings(text, "app.ini").map((s) => s.path.join("."));

  it("are read with spaces inside and around the brackets, and a note behind them", () => {
    expect(paths("[ server ]\nport=1\n")).toEqual(["server.port"]);
    expect(paths("  [[server.main]]  ; the first\nport=1\n")).toEqual(["server.main.port"]);
    expect(paths("[server\nport=1\n")).toEqual(["port"]);
  });

  it("take no time worth speaking of in a line that opens one and goes on with spaces", () => {
    const start = performance.now();
    expect(paths(`[${" ".repeat(100_000)}\nport=1\n`)).toEqual(["port"]);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("a value of another kind than the one that stands there", () => {
  const JS = 'const port = 80;\nconst cfg = { debug: false, level: Level.Info, name: "x", none: null };\n';
  const JSON_FILE = '{ "timeout": 30, "debug": true, "name": "x" }\n';
  const TOML = "on = true\nn = 3\nday = 2020-01-01\n";
  it.each([
    ["Set debug to on in a.js", JS, JS.replace("debug: false", "debug: true")],
    ["Set debug to TRUE in a.js", JS, JS.replace("debug: false", "debug: true")],
    ["Set level to Level.Debug in a.js", JS, JS.replace("Level.Info", "Level.Debug")],
    ["Set port to -1.5 in a.js", JS, JS.replace("80", "-1.5")],
    ["Set port to 0x1F in a.js", JS, JS.replace("80", "0x1F")],
    ["Set port to undefined in a.js", JS, JS.replace("80", "undefined")],
    ['Set port to "auto" in a.js', JS, JS.replace("80", '"auto"')],
    ['Set none to "abc" in a.js', JS, JS.replace("null", '"abc"')],
    ["Set name to auto in a.js", JS, JS.replace('"x"', '"auto"')],
    ["Set ON to no in a.py", "ON = True\n", "ON = False\n"],
    ["Set T to none in a.py", "T = 5\n", "T = None\n"],
    ["Set T to true in a.py", "T = 5\n", "T = True\n"],
    ["Set X to nil in a.rb", "X = 5\n", "X = nil\n"],
    ["Change retries from 3 to 5 in a.js", "f({ retries: 3 });\n", "f({ retries: 5 });\n"],
    ["Set debug to off in a.json", JSON_FILE, JSON_FILE.replace("true", "false")],
    ["Set debug to No in a.json", JSON_FILE, JSON_FILE.replace("true", "false")],
    ["Set debug to False in a.json", JSON_FILE, JSON_FILE.replace("true", "false")],
    ['Set debug to "off" in a.json', JSON_FILE, JSON_FILE.replace("true", '"off"')],
    ['Set timeout to "60s" in a.json', JSON_FILE, JSON_FILE.replace("30", '"60s"')],
    ["Set name to off in a.json", JSON_FILE, JSON_FILE.replace('"x"', '"off"')],
    ["Set on to off in a.toml", TOML, TOML.replace("true", "false")],
    ["Set day to 2022-02-03 in a.toml", TOML, TOML.replace("2020-01-01", "2022-02-03")],
    ['Set n to "2022-02-03" in a.toml', TOML, TOML.replace("3", '"2022-02-03"')],
    ["Set url to http://a.b/c?x=1&y=2 in a.env", "url=x\n", "url=http://a.b/c?x=1&y=2\n"],
  ])("is written the way the file writes it: %s", (goal, before, after) => {
    expect(goalOnFile(goal, goal.split(" ").at(-1) ?? "", before)).toBe(after);
  });

  it.each([
    ["Set port to auto in a.js", JS],
    ["Set debug to enabled in a.js", JS],
    ["Set none to abc in a.js", JS],
    ["Set port to None in a.js", JS],
    ["Set port to 007 in a.js", JS],
    ["Change retries from 3 to unlimited in a.js", "f({ retries: 3 });\n"],
    ["Set T to twenty in a.py", "T = 5\n"],
    ["Set debug to disabled in a.json", JSON_FILE],
    ["Set timeout to about 60 in a.json", JSON_FILE],
    ["Set timeout to 60s in a.json", JSON_FILE],
    ["Set timeout to 6O in a.json", JSON_FILE],
    ["Set timeout to 1e400 in a.json", JSON_FILE],
    ["Set timeout to 12345678901234567890 in a.json", JSON_FILE],
    ["Set n to 2022-02-03 in a.toml", TOML],
    ["Set n to six in a.toml", TOML],
    ["Set day to 2022-02-30 in a.toml", TOML],
    ["Set day to tomorrow in a.toml", TOML],
    ["Set on to enabled in a.toml", TOML],
  ])("is asked about when it may be a text: %s", (goal, before) => {
    expect(goalOnFile(goal, goal.split(" ").at(-1) ?? "", before)).toMatch(/^REFUSED .*put it in quotes/);
  });
});

describe("a value over several lines", () => {
  it.each([
    ["a.env", "MSG=\"one\ntwo=2\"\nPORT=1\n"],
    ["a.env", "MSG='one\ntwo=2'\nPORT=1\n"],
    ["a.toml", "msg = '''one\ntwo = 2'''\nport = 1\n"],
    ["a.toml", 'msg = """\none\n"""\nport = 1\n'],
    ["a.yaml", 'msg: "one\n  two: 2"\nport: 1\n'],
    ["a.yaml", "msg: one\n  two\nport: 1\n"],
    ["a.yaml", "msg: |\n  one\nport: 1\n"],
  ])("is not replaced in part, and holds no settings: %s %j", (file, text) => {
    expect(goalOnFile(`Set msg to x in ${file}`, file, text)).toMatch(/^REFUSED .*several lines/);
    expect(goalOnFile(`Set two to 3 in ${file}`, file, text)).toMatch(/^REFUSED .*found no setting/);
    expect(goalOnFile(`Set port to 9 in ${file}`, file, text)).toBe(text.replace(/1\n$/, "9\n"));
  });

  it("is only one when the quotes close", () => {
    expect(goalOnFile("Set a to 2 in a.env", "a.env", "a=\"x\nb=1\n")).toBe("a=2\nb=1\n");
    expect(goalOnFile("Set a to 2 in a.yaml", "a.yaml", "a: 1\n\n# note\nb: 1\n")).toBe("a: 2\n\n# note\nb: 1\n");
  });
});

describe("changing a value from one to another in code", () => {
  const change = (file: string, before: string): string => goalOnFile(`Change from 30 to 60 in ${file}`, file, before);

  it("changes every match of a line and leaves the comment behind it", () => {
    expect(change("a.js", "wait(30); t = 30; // was 30\nf(30)\n")).toBe("wait(60); t = 60; // was 30\nf(60)\n");
  });

  it("takes time in proportion to the size of the file", () => {
    const rows = (n: number): string => `[\n${Array.from({ length: n }, (_, i) => `  { "id": ${i}, "color": "red" }`).join(",\n")}\n]\n`;
    const text = rows(20_000);
    const started = performance.now();
    const done = applySurgicalEditToText(text, { op: "replace_text", relativePath: "data.json", find: "red", replace: "blue", whole: true });
    expect(done.ok && done.nextContent.match(/"blue"/g)?.length).toBe(20_000);
    // Looking at every value for every match took minutes.
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
