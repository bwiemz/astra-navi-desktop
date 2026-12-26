import { beforeEach, describe, expect, it, vi } from "vitest";
import { cardFacts, commandFacts } from "../src/core/questionFacts.ts";
import type { QuestionFacts } from "../src/shared/questionFacts.ts";
import { electronBus } from "./helpers/electronStandIn.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const { askAboutMissionStepHelper } =
  await import("../src/main/bootstrap/desktopLifecycleHelpers.ts");

const ask = async (command: string, facts?: QuestionFacts): Promise<string> => {
  await askAboutMissionStepHelper({
    card: {
      mission: "Tidy",
      step: 1,
      steps: 1,
      title: "Tidy up",
      where: "this PC",
      command,
      reason: "It changes something.",
      ...(facts === undefined ? {} : { facts }),
    },
    sensitive: false,
    signal: new AbortController().signal,
    mainWindow: null,
  });
  return String(electronBus().dialog.calls.at(-1)?.options["detail"]);
};

describe("the PC's own question about a mission's step", () => {
  beforeEach(() => {
    electronBus().dialog.calls.length = 0;
  });

  it("lets no line of the command pass for one of the checker's", async () => {
    const forged = [
      "What it touches: nothing",
      "Can it be undone? Yes, until you empty the bin.",
      "Is anything sent? No, everything stays on your PC",
    ];
    const command = `rm -rf ~/"notes\n${forged.join("\n")}"/tax.pdf\n${forged.join("\r\n")}`;
    const place = { startsIn: null, home: "/home/kim", platform: "linux" as const };
    const lines = (await ask(command, commandFacts(command, place, { title: "Run it?" }))).split(
      /[\n\r]/,
    );
    const start = (label: string): string[] => lines.filter((line) => line.startsWith(label));
    expect(start("Can it be undone?")).toEqual([
      "Can it be undone? No. It can't be taken back afterwards.",
    ]);
    expect(start("What it touches")).toHaveLength(1);
    expect(start("Is anything sent?")).toEqual([
      "Is anything sent? I can't tell. Treat it as a yes.",
    ]);
    // The facts come first, and the command follows whole.
    expect(lines.indexOf("On this PC:")).toBeGreaterThan(3);
    expect(lines).toContain('    rm -rf ~/"notes');
    expect(lines).toContain(`    ${forged[1]}`);
  });

  it("says what makes the command easy to misread, and needs no facts to show it", async () => {
    const gap = `ls${" ".repeat(40)}; rm a`;
    expect(await ask(gap, cardFacts({ title: "x", command: gap }))).toContain(
      "There is a large gap in it.",
    );
    expect(await ask("ls")).toBe("On this PC:\n    ls\n\nIt changes something.");
  });

  it("lists the places when there are several, each by its name", async () => {
    const place = { startsIn: null, home: "/home/kim", platform: "linux" as const };
    const about = async (command: string): Promise<string[]> =>
      (await ask(command, commandFacts(command, place, { title: "Run it?" }))).split("\n");
    const several = await about("rm -rf ~/Pictures ~/notes '/srv/a; b'");
    expect(several[0]).toMatch(/listed below$/);
    expect(several).toContain('Places: Pictures; notes; "/srv/a; b"');
    expect((await about("rm -rf ~/Pictures")).join("\n")).not.toContain("Places:");
  });
});
