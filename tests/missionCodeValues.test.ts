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
