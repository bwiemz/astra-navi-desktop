import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { pathHeWrote } from "../src/core/runtimeTruth/fileStates.ts";

/**
 * A bare file name goes to her own folder. A small model passes one although he named a place, and the
 * file then lies where he does not look for it.
 */
let home: string;
let own: string;
let asked: number;
let outside: number;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "astra-where-"));
  own = join(home, "Documents", "Astra-Navi");
  await mkdir(own, { recursive: true });
  asked = 0;
  outside = 0;
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function call(request: string | null, name: string, input: unknown): Promise<string> {
  const host: ToolHost = {
    policy: () => ({ workspace: own, home, readOutsideText: false }),
    memory: undefined as never,
    web: undefined as never,
    currentOwnerMessage: () => request,
    learnAddresses: () => undefined,
    noteOutsideText: () => {
      outside += 1;
    },
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    ask: () => {
      asked += 1;
      return Promise.resolve(true);
    },
    step: () => 1,
  };
  const tool = createTools(host)[name];
  if (!tool) throw new Error(`expected the tool ${name}`);
  return String(await tool.handler(input as never));
}
const write = (request: string | null, path: string) => call(request, "write_file", { path, content: "tee time" });

describe("a bare file name", () => {
  it("is sent back when he named another place, before he is asked", async () => {
    for (const request of [
      "Create golf.txt in my home folder that says tee time.",
      "Leg golf.txt in meinen Benutzerordner.",
      "Put golf.txt on my desktop.",
    ]) {
      const told = await write(request, "golf.txt");
      expect(told, request).toMatch(/^That failed: nothing was saved\./);
      expect(told, request).toContain(join(own, "golf.txt"));
    }
    expect(await write("Create golf.txt in my home folder.", "golf.txt")).toContain(`"${join(home, "golf.txt")}"`);
    expect(asked).toBe(0);
    await expect(readFile(join(own, "golf.txt"), "utf8")).rejects.toThrow();
  });

  it("is saved in her own folder when he named no place, or that one", async () => {
    for (const [request, name] of [
      ["Create a.txt that says tee time.", "a.txt"],
      ["Save b.txt in your own folder.", "b.txt"],
      ["Save c.txt in my documents.", "c.txt"],
      [null, "d.txt"],
    ] as const) {
      expect(await write(request, name), name).not.toContain("That failed");
      expect(await readFile(join(own, name), "utf8"), name).toBe("tee time");
    }
  });

  it("goes where the whole path says", async () => {
    expect(await write("Create golf.txt in my home folder.", join(home, "golf.txt"))).not.toContain("That failed");
    expect(await readFile(join(home, "golf.txt"), "utf8")).toBe("tee time");
    // He is asked, and she insists on her own folder: his yes counts.
    expect(await write("Create golf.txt in my home folder.", join(own, "golf.txt"))).not.toContain("That failed");
  });
});

describe("a move that printed nothing", () => {
  it("does not count as text from outside, and what printed something does", async () => {
    await write("Create a.txt that says tee time.", "a.txt");
    expect(await call("Rename it to b.txt.", "run_command", { command: "mv a.txt b.txt" })).toContain("(no output)");
    expect(outside).toBe(0);
    await call("Rename it back, and tell me.", "run_command", { command: "mv -v b.txt a.txt" });
    expect(outside).toBe(1);
    await call("Show it.", "run_command", { command: "cat a.txt" });
    expect(outside).toBe(2);
  });
});

/** Asked about ~/Documents/club.txt she passed "club.txt", which is looked for in her own folder: 14 times of 25. */
describe("a file to be read", () => {
  it("is named with the path he wrote when only its name was passed", async () => {
    for (const [request, path, wrote] of [
      ["What does ~/Documents/club.txt say?", "club.txt", "~/Documents/club.txt"],
      ["Que dit Bo dans ~/Documents/Club.txt ?", "Documents/club.txt", "~/Documents/Club.txt"],
      ['Read "/data/My files/club.txt", please.', "club.txt", "/data/My files/club.txt"],
      ["Lies „~/Meine Dateien/club.txt“ vor.", "./club.txt", "~/Meine Dateien/club.txt"],
      ["総まとめ： ~/書類/club.txt", "club.txt", "~/書類/club.txt"],
      [String.raw`Summarize C:\Users\alex\club.txt`, "club.txt", String.raw`C:\Users\alex\club.txt`],
    ] as const) {
      const told = await call(request, "read_file", { path });
      expect(told, request).toMatch(/^That failed: /);
      expect(told, request).toContain(`The message says "${wrote}": call this again`);
    }
  });

  it("is only told as missing where he wrote no path, two of them, or another file", async () => {
    for (const request of [
      "What does club.txt say?",
      "Compare ~/a/club.txt with ~/b/club.txt.",
      "What does ~/Documents/myclub.txt say?",
      "See https://example.com/club.txt",
      null,
    ]) {
      const told = await call(request, "read_file", { path: "club.txt" });
      expect(told, String(request)).toContain("ENOENT");
      expect(told, String(request)).not.toContain("The message says");
    }
    expect(pathHeWrote("/etc/club.txt", "~/etc/club.txt")).toBeUndefined();
    expect(pathHeWrote("../club.txt", "~/x/../club.txt")).toBeUndefined();
  });
});
