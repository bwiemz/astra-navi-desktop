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

  it("is a comment that is searched for", async () => {
    const files = { "src/a.js": "// TODO: x\nlet a = 1;\n" };
    expect(await found("Find all TODO comments in src/a.js and list them in report.md", files)).toEqual(["- // TODO: x"]);
  });
});
