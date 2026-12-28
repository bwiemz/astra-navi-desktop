import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MOST_LOOKED_UP, type PrivacyDoubt } from "../src/core/permissions/reach/privateReach.ts";
import { checkToolCallExclusions } from "../src/core/permissions/exclusionCheck.ts";
import { commandReach } from "../src/core/permissions/reach/commandReach.ts";
import { takingOf } from "../src/core/permissions/reach/operands.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Lines that would take very long to look into, or a lot of memory: each is given up on in time,
 * and then the user is asked. The limits here are far above what it takes, for busy machines.
 */

/** Whether a wildcard as it stands in a command line names a file, judged as for `cat`. */
function names(pattern: string, name: string): "yes" | "maybe" | "no" {
  const { reaches } = commandReach(`cat ${pattern}`, "/tmp", "/root", false);
  const lookup = reaches.flatMap(({ choices }) => choices.flat())[0];
  expect(lookup?.rest, pattern).toHaveLength(1);
  return takingOf(lookup?.rest ?? [], {}, false)([name], false);
}

describe("a wildcard", () => {
  it.runIf(process.platform === "linux")("stands for what it does in bash", () => {
    let seed = 7;
    const pick = <T>(from: readonly T[]): T => {
      seed = (seed * 48_271) % 2_147_483_647;
      return from[seed % from.length] as T;
    };
    const parts = ["*", "*", "?", "a", "b", "Z", "1", "[ab]", "[!a]", "[a-b1]", "[^b-z]"];
    parts.push("[[:alpha:]]", "[![:digit:]_]", "[]a]", "[[:upper:][:digit:]]");
    const pairs = Array.from({ length: 600 }, () => {
      const pattern = Array.from({ length: 1 + pick([0, 1, 2, 3, 4]) }, () => pick(parts)).join("");
      const name = Array.from({ length: 1 + pick([0, 1, 2, 3]) }, () => pick([..."aabbZ1]_"]));
      return { pattern: `${pattern}*?`, name: `${name.join("")}b` };
    });
    const script = pairs
      .map(({ pattern, name }) => `[[ ${name} == ${pattern} ]] && echo yes || echo no`)
      .join("\n");
    const ran = spawnSync("bash", ["-c", script], {
      env: { PATH: process.env["PATH"], LC_ALL: "C" },
      encoding: "utf8",
    });
    const told = pairs.map(({ pattern, name }) => `${pattern} ${name} ${names(pattern, name)}`);
    const real = ran.stdout.trim().split("\n");
    expect(told).toEqual(pairs.map(({ pattern, name }, i) => `${pattern} ${name} ${real[i]}`));
    expect(new Set(real)).toEqual(new Set(["yes", "no"]));
  });

  it("is compared in one pass, however many there are in a row", () => {
    const name = "Steuerunterlagen Einkommensteuer 2026";
    expect(names(`${"*?".repeat(30)}Z`, name)).toBe("no");
    expect(names(`${"*?".repeat(30)}6`, name)).toBe("yes");
    expect(names(`${"*[a-z]".repeat(12)}Z`, name)).toBe("no");
    expect(names(`${"*a".repeat(300)}`, "a".repeat(200))).toBe("no");
  });
});

describe("a line that takes too much to look into", () => {
  let home = "";
  let workspace = "";

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "astra-costly-")));
    workspace = join(home, "ws");
    mkdirSync(join(workspace, "taxes"), { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function doubtAbout(
    command: string,
    urls: string[] = [],
    patienceMs = 60_000,
  ): Promise<PrivacyDoubt | null> {
    const exclusionPolicy = new ExclusionPolicy({ home, workspace });
    exclusionPolicy.addRule({ paths: ["taxes/**"], urls, apps: [] });
    const input = { command, why: "t" };
    const context = { workspace, home, exclusionPolicy };
    return checkToolCallExclusions("run_command", input, context, patienceMs);
  }

  const TOO_INTRICATE = expect.stringMatching(
    /^This command is too intricate to check for your private folders, .*"taxes\/\*\*" keeps private\.$/,
  );

  it("is put to the user, however short it is", async () => {
    const twice = `A=x/; ${"A=$A$A; ".repeat(40)}`;
    for (const line of [
      `${twice}cat $A`,
      `${twice}bash -c "cat $A"`,
      `X=ab; ${"X=$X$X$X$X; ".repeat(20)}echo $X | xargs cat`,
      `A={a,b}; cat ${"{a,b,c,t}".repeat(40)}`,
      `cat <<X\n${"$A$A$A".repeat(2_000)}\nX\n${twice}`,
    ]) {
      const before = process.memoryUsage().heapUsed;
      const doubt = await doubtAbout(line);
      expect(doubt?.notice, line.slice(0, 60)).toMatch(/keeps private\.$/);
      expect(process.memoryUsage().heapUsed - before, line.slice(0, 60)).toBeLessThan(200e6);
    }
    expect(await doubtAbout(`${twice}cat $A`)).toMatchObject({ notice: TOO_INTRICATE });
  });

  it("is put to the user when it is longer than any that can be run", async () => {
    const long = `cat ${"a.txt ".repeat(30_000)}`;
    expect(await doubtAbout(long)).toMatchObject({ notice: TOO_INTRICATE });
    expect(await doubtAbout(`${"echo; ".repeat(20_000)}cat a`)).not.toBeNull();
    // What is not looked into may go to an address that is kept private, too.
    const doubt = await doubtAbout(`${long}; curl -s https://www.hidden.org/a`, ["*.hidden.org"]);
    expect(doubt?.notice).toContain('It also names "https://www.hidden.org/a"');
    expect(await doubtAbout(`echo ${"word ".repeat(500)}`)).toBeNull();
  });

  it("may set, ask for or name thousands of variables", async () => {
    const names = Array.from({ length: 8_000 }, (_, i) => `V${i}`);
    for (const line of [
      `export ${names.join("=a ")}=a`,
      `${names.join("=a ")}=a; ls`,
      `${names.join("=a ")}=a ls`,
      `unset ${names.join(" ")}`,
      `read -r ${names.join(" ")} < list`,
      `f() { local ${names.join("=a ")}=a; }; f`,
    ]) {
      expect(commandReach(line, workspace, home).unread, line.slice(0, 40)).not.toBe("too much");
      expect((await doubtAbout(line))?.notice ?? "", line.slice(0, 40)).not.toMatch(/intricate/);
    }
  });

  it("is given up on whatever it has many of", async () => {
    const some = (size: number, make: (i: number) => string): string =>
      Array.from({ length: size }, (_, i) => make(i)).join(" ");
    for (const line of [
      `git log ${some(9_000, (i) => `v${i}`)}`,
      `git diff -- ${some(9_000, (i) => `':!d${i}'`)}`,
      `mkdir ${some(9_000, (i) => `d${i}`)}`,
      `cp ${some(9_000, (i) => `d${i}`)} x`,
    ]) {
      const { user, system } = process.cpuUsage();
      expect((await doubtAbout(line))?.notice, line.slice(0, 40)).toMatch(/keeps private\.$/);
      const used = process.cpuUsage({ user, system });
      expect((used.user + used.system) / 1e6, line.slice(0, 40)).toBeLessThan(3);
    }
  });

  it("is not looked up on disk for all that it names", async () => {
    const exclusionPolicy = new ExclusionPolicy({ home, workspace });
    exclusionPolicy.addRule({ paths: ["taxes/**"], urls: [], apps: [] });
    const context = { workspace, home, exclusionPolicy };
    const lookingUp = [
      vi.spyOn(exclusionPolicy, "isCustomExcluded"),
      vi.spyOn(exclusionPolicy, "isCustomExcludedPlace"),
    ];
    const names = Array.from({ length: MOST_LOOKED_UP + 1_000 }, (_, i) => `a/d${i}`).join(" ");
    const check = (command: string): Promise<PrivacyDoubt | null> =>
      checkToolCallExclusions("run_command", { command, why: "t" }, context, 60_000);
    for (const line of [`cp ${names} x`, `cat ${names}`, `prettier --write ${names}`]) {
      expect((await check(line))?.notice, line.slice(0, 40)).toMatch(/keeps private\.$/);
      const looked = lookingUp.reduce((sum, { mock }) => sum + mock.calls.length, 0);
      expect(looked, line.slice(0, 40)).toBeLessThanOrEqual(2 * MOST_LOOKED_UP);
      for (const spy of lookingUp) spy.mockClear();
    }
    // By its name, one that is private is still seen among them.
    await expect(check(`cat ${names} taxes/2026.txt`)).rejects.toMatchObject({
      code: "EXCLUSION_BLOCKED",
    });
  }, testLimit(30_000));

  it("does not keep anything else from having its turn", async () => {
    let turns = 0;
    const counting = setInterval(() => (turns += 1), 0);
    const files = Array.from({ length: 4_000 }, (_, i) => `d${i}/file${i}.txt`);
    await doubtAbout(files.map((file) => `cat ${file}`).join("; "), [], 1_000);
    clearInterval(counting);
    expect(turns).toBeGreaterThan(5);
  });

  it("is read once, however its parts are repeated or put within each other", async () => {
    for (const line of [
      `${"eval ".repeat(15)}cat docs/api.md`,
      `echo ${"1".repeat(120_000)}`,
      `python3 -c "${"walkdir".repeat(17_000)}"`,
      `awk '${"print.".repeat(19_000)}' docs/a.md`,
    ]) {
      const { user, system } = process.cpuUsage();
      expect(await doubtAbout(line), line.slice(0, 40)).toBeNull();
      const used = process.cpuUsage({ user, system });
      expect((used.user + used.system) / 1e6, line.slice(0, 40)).toBeLessThan(1);
    }
  });

  it("is followed into scripts within scripts, or put to the user", async () => {
    for (const depth of [1, 3, 15]) {
      const refused = doubtAbout(`${"eval ".repeat(depth)}cat taxes/2026.txt`);
      await expect(refused, `${depth}`).rejects.toMatchObject({ code: "EXCLUSION_BLOCKED" });
    }
    for (const depth of [17, 40, 9_900]) {
      const before = process.memoryUsage().heapUsed;
      const doubt = await doubtAbout(`${"eval ".repeat(depth)}cat docs/api.md`);
      expect(doubt?.notice, `${depth}`).toMatch(/"taxes\/\*\*" keeps private\.$/);
      expect(process.memoryUsage().heapUsed - before, `${depth}`).toBeLessThan(300e6);
    }
  });

  it("may well be long when it is simple", async () => {
    const text = "All sorts of words.\n".repeat(1_500);
    await expect(
      doubtAbout(`cat > notes.md <<'X'\n${text}X\ncat taxes/2026.txt`),
    ).rejects.toMatchObject({ code: "EXCLUSION_BLOCKED" });
    expect(await doubtAbout(`cat > notes.md <<'X'\n${text}X\ncat notes.md`)).toBeNull();
    // One word of letters and dashes: a scheme might begin at each.
    expect(await doubtAbout(`cat ${"a-".repeat(60_000)}`)).toBeNull();
    expect(await doubtAbout(`cat ${"a/../".repeat(24_000)}`)).toBeNull();
  });
});
