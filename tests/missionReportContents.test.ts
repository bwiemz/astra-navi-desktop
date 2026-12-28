import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { makeMissionRig, runGoal, type MissionRig } from "./helpers/missionGoalRun.ts";

const rigs: MissionRig[] = [];
afterEach(() => {
  for (const rig of rigs.splice(0)) rmSync(rig.base, { recursive: true, force: true });
});

/** The lines of report.md that hold what was found, or the reason there is no report. */
async function found(goal: string, files: Record<string, string>): Promise<string[] | string> {
  const rig = makeMissionRig({ files });
  rigs.push(rig);
  const { mission, cards } = await runGoal(rig, goal);
  const text = rig.read("report.md");
  if (text === null) return `${mission?.state ?? ""} ${mission?.haltReason ?? ""}`;
  for (const secret of ["hunter2correct", "tok_aaaaaaaa1", "s3cr3tvalue1"]) expect(JSON.stringify(cards) + text).not.toContain(secret);
  return text.split("\n").filter((line) => line.startsWith("- "));
}

describe("a value in a report", () => {
  it.each([
    ["team.yml", "wifi: home\npasswords:\n  alice: hunter2correct\n", ["- wifi: home", "- passwords.alice: [hidden]"]],
    ["team.json", '{"tokens":["tok_aaaaaaaa1"],"users":[{"name":"Ann","password":"hunter2correct"}]}', ["- tokens: [hidden]", "- users[0].name: Ann", "- users[0].password: [hidden]"]],
    ["team.ini", "[secrets]\nmain = s3cr3tvalue1\n[ui]\nmain = blue\n", ["- secrets.main: [hidden]", "- ui.main: blue"]],
  ])("is hidden when the group around it is called a secret: %s", async (name, source, lines) => {
    expect(await found(`Write a summary of ${name} to report.md`, { [name]: source })).toEqual(lines);
  });

  it("is hidden when a sentence says that it is one", async () => {
    const notes = "meeting at 5\nmy password is hunter2correct\nPIN: 4821\n";
    expect(await found("Write a summary of notes.txt to report.md", { "notes.txt": notes })).toEqual(["- meeting at 5", "- my password is [hidden]", "- PIN: [hidden]"]);
  });

  it.each([
    ["The password for the wifi is Blue42Sky", "The password for the wifi is [hidden]"],
    ["Password (wifi): Blue42Sky", "Password (wifi): [hidden]"],
    ["The wifi password is sunshine", "The wifi password is [hidden]"],
    ["password = correct horse battery", "password = [hidden]"],
    ["Das Passwort f\u00FCr das WLAN ist Blue42Sky", "Das Passwort f\u00FCr das WLAN ist [hidden]"],
    ["Blue42Sky is the wifi password", "[hidden] is the wifi password"],
    ["login tom / Hunter2!", "login tom / [hidden]"],
    ["user tom, pass Hunter2!", "user tom, pass [hidden]"],
    ["The PIN for the door is 4711.", "The PIN for the door is [hidden]."],
    ["the door code is 4711", "the door code is [hidden]"],
    ["seed phrase: apple river stone", "seed phrase: [hidden]"],
    ["wifi password - purple horse", "wifi password - [hidden]"],
    ["API key \u2013 Blue42Sky", "API key \u2013 [hidden]"],
    ["PIN - 4711", "PIN - [hidden]"],
    ["pin code 4711", "pin code [hidden]"],
    ["login: tom, Hunter2!", "login: tom, [hidden]"],
    ["Password | Hunter2!", "Password | [hidden]"],
    ["Wifi: MyNet, key Zx9kL2mQ7", "Wifi: MyNet, key [hidden]"],
    ["Netflix Zx9kL2mQ7 (password)", "Netflix [hidden] (password)"],
    ["old password Hunter2!, new one Zx9kL2mQ7", "old password [hidden], new one [hidden]"],
    ["Secret answer: Fluffy", "Secret answer: [hidden]"],
    ["2FA backup codes: 1234-5678, 8765-4321", "2FA backup codes: [hidden]"],
  ])("is hidden however the line says that it is one: %s", async (line, shown) => {
    expect(await found("Write a summary of notes.txt to report.md", { "notes.txt": `first\n${line}\n` })).toEqual(["- first", `- ${shown}`]);
  });

  it("is hidden below a column of passwords, however that is written", async () => {
    const files = { "users.csv": '"user","pass word"\n"ann","Hunter2!"\n' };
    expect(await found("Write a summary of users.csv to report.md", files)).toEqual(['- "user","pass word"', '- "ann",[hidden]']);
  });

  it.each(["pw", "pass", "token", "Wifi key", "Access code", "PIN"])("is hidden below a column called %s", async (head) => {
    const csv = { "team.csv": `name,${head},city\ntim,Zx9kL2mQ7,Berlin\n` };
    expect(await found("Write a summary of team.csv to report.md", csv)).toEqual([`- name,${head},city`, "- tim,[hidden],Berlin"]);
    const table = { "team.md": `| name | ${head} |\n|---|---|\n| tim | Zx9kL2mQ7 |\n` };
    expect(await found("Write a summary of team.md to report.md", table)).toEqual([`- | name | ${head} |`, "- |---|---|", "- | tim | [hidden] |"]);
  });

  it.each(["code", "key", "number"])("is shown below a column called %s when it is a short word or a number", async (head) => {
    const files = { "parts.csv": `name,${head},city\nbolt,1204,Berlin\n` };
    expect(await found("Write a summary of parts.csv to report.md", files)).toEqual([`- name,${head},city`, "- bolt,1204,Berlin"]);
  });

  it.each(["pw.txt", "pins.txt", "recovery-codes.txt", "wallet-seed.txt", "seed phrase.txt", "logins.csv"])("is not read from %s", async (name) => {
    expect(await found(`Write a summary of "${name}" to report.md`, { [name]: "a\n" })).toMatch(/passwords, keys or private data/);
  });

  it.each([
    "the password for the shop is unchanged", "username / password required", "Login via https://example.com/login", "user guide / chapter2",
    "account number: 12345", "login count: 1,200", "token count is 4096", "pass: 12, led_pin: 4", "2024 was the secret year", "API key is required for this",
    "Password - required for the shop", "The secret - as always - is patience", "pin 4711 connectors", "Name | Password",
  ])("is shown in a line that only speaks of one: %s", async (line) => {
    expect(await found("Write a summary of notes.txt to report.md", { "notes.txt": `first\n${line}\n` })).toEqual(["- first", `- ${line}`]);
  });

  it("is shown when its name only sounds like one", async () => {
    const source = "max_tokens = 4096\nkeyboard = us\n[keys]\nup = w\n";
    expect(await found("Write a summary of app.ini to report.md", { "app.ini": source })).toEqual(["- max_tokens: 4096", "- keyboard: us", "- keys.up: w"]);
    const notes = "the password is required\na secret garden tour\ntokens used: 500\n";
    expect(await found("Write a summary of notes.txt to report.md", { "notes.txt": notes })).toEqual(["- the password is required", "- a secret garden tour", "- tokens used: 500"]);
  });

  it("is hidden on every line of a private key", async () => {
    const note = "Our key\n-----BEGIN PRIVATE KEY-----\ns3cr3tvalue1\nabcdefghijkl\n-----END PRIVATE KEY-----\nthanks\n";
    expect(await found("Write lines 3-4 of note.txt to report.md", { "note.txt": note })).toMatch(/^NEEDS_CLEARER_GOAL There is no text I can write down on lines 3-4 of "note.txt"/);
    expect(await found("Write lines 5-6 of note.txt to report.md", { "note.txt": note })).toEqual(["- thanks"]);
  });

  it("is not looked up when it is one", async () => {
    expect(await found("Create report.md with alice from team.ini", { "team.ini": "[passwords]\nalice = hunter2correct\n" })).toMatch(/^NEEDS_CLEARER_GOAL .*secret/);
    expect(await found("Create report.md with alice from team.ini", { "team.ini": "[birthdays]\nalice = May\n" })).toEqual(["- birthdays.alice: May"]);
  });
});

describe("what a report takes from its source", () => {
  const log = { "server.log": "error: one\nWARN w1\nerror: two\nWARN w2\nerror: three\n" };

  it("is every line that was asked for", async () => {
    expect(await found("Create report.md with the last warning and the last error from server.log", log)).toEqual(["- WARN w2", "- error: three"]);
    expect(await found("Write the first error from server.log and the last error from server.log to report.md", log)).toEqual(["- error: one", "- error: three"]);
    expect(await found("Create report.md with the last error from server.log", log)).toEqual(["- error: three"]);
    expect(await found("Create report.md with the second line of server.log", log)).toEqual(["- WARN w1"]);
  });

  it("comes from the section that is named", async () => {
    const files = { "config.ini": "[db]\nport = 1\n[web]\nport = 80\n" };
    expect(await found("Create report.md with the port in the web section of config.ini", files)).toEqual(["- web.port: 80"]);
    expect(await found("Create report.md with port from config.ini", files)).toEqual(["- db.port: 1", "- web.port: 80"]);
  });

  it("comes from the file that was read before", async () => {
    const files = { "notes.txt": "alpha\nbeta\n", "other.txt": "gamma\n" };
    expect(await found("Read notes.txt and write a summary to report.md", files)).toEqual(["- alpha", "- beta"]);
  });

  it("is what a list has as a task, not its heading", async () => {
    const files = { "todo.md": "# TODO\n\n- [ ] wash car\n- [x] call mom\n- a note\n\n## Todo list\n" };
    for (const goal of ["Write a list of the todos in todo.md to report.md", "Extract all todos from todo.md into report.md"]) {
      expect(await found(goal, files)).toEqual(["- [ ] wash car", "- [x] call mom"]);
    }
    expect(await found("Extract all todos from todo.md into report.md", { "todo.md": "# TODO\nwash car\n" })).toMatch(/I found no todos/);
    expect(await found("Read todo.md and write what is still open to report.md", files)).toMatch(/^NEEDS_CLEARER_GOAL/);
  });

  it("is an error, not a line that only has the word", async () => {
    const files = { "build.log": "error handling enabled\nERROR missing semicolon\nsrc/a.ts:3:5 error TS1005: x\nTypeError: y\n0 errors\n2 errors found\nlevel=error msg=z\n" };
    expect(await found("Extract the errors from build.log into report.md", files)).toEqual([
      "- ERROR missing semicolon", "- src/a.ts:3:5 error TS1005: x", "- TypeError: y", "- level=error msg=z",
    ]);
    const plain = { "notes.txt": "all good\nan error in the bill\n" };
    expect(await found("Extract the errors from notes.txt into report.md", plain)).toEqual(["- an error in the bill"]);
  });

  it("is the whole file when it is called what is in it", async () => {
    const files = { "prices.txt": "Soup 3.50\nBread 2.00\n", "price.json": '{"price": 3, "tax": 1}' };
    expect(await found("Write the prices from prices.txt to report.md", files)).toEqual(["- Soup 3.50", "- Bread 2.00"]);
    expect(await found("Write the price from price.json to report.md", files)).toEqual(["- price: 3"]);
  });

  it("is a comment that is searched for", async () => {
    const files = { "src/a.js": "// TODO: x\nlet a = 1;\n" };
    expect(await found("Find all TODO comments in src/a.js and list them in report.md", files)).toEqual(["- // TODO: x"]);
  });
});
