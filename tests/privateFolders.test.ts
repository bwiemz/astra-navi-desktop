import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExclusionPolicy, type ExclusionPolicyOptions } from "../src/core/exclusionPolicy.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";

/** Looking up, for a command that reads a whole folder, what a rule with a wildcard names in it. */

let home = "";
let workspace = "";

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "astra-folders-")));
  workspace = join(home, "proj");
  folder("src");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function folder(...names: string[]): string {
  const path = join(workspace, ...names);
  mkdirSync(path, { recursive: true });
  return path;
}

function policy(path: string, options: ExclusionPolicyOptions = {}): ExclusionPolicy {
  const made = new ExclusionPolicy({ home, workspace, ...options });
  made.addRule({ paths: [path], urls: [], apps: [] });
  return made;
}

function commitAll(): void {
  const who = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
  execFileSync("git", ["add", "."], { cwd: workspace });
  execFileSync("git", [...who, "commit", "-qm", "all"], { cwd: workspace });
}

const later = (): number => performance.now() + 60_000;

/** More entries than a search that gives up early would look at. */
function manyPackages(): void {
  for (let pkg = 0; pkg < 60; pkg += 1) {
    const dist = folder("node_modules", `pkg${pkg}`, "dist");
    for (let file = 0; file < 200; file += 1) writeFileSync(join(dist, `f${file}.js`), "");
  }
}

describe("what a wildcard rule names inside a folder", () => {
  it("is nothing in a large project that has no such folder, and looking lets others run", async () => {
    manyPackages();
    let turns = 0;
    const counting = setInterval(() => (turns += 1), 0);
    const found = await policy("**/taxes/**").findCustomExcludedUnder(workspace, {
      until: later(),
    });
    clearInterval(counting);
    expect(found).toEqual({ places: [], complete: true });
    expect(turns).toBeGreaterThan(3);
  }, 60_000);

  it("is found however deep it is, with the rule that names it", async () => {
    manyPackages();
    folder("a", "b", "c", "d", "e", "f", "taxes");
    const found = await policy("**/taxes/**").findCustomExcludedUnder(workspace, {
      until: later(),
    });
    expect(found.places).toHaveLength(1);
    expect(found.places[0]).toMatchObject({
      pattern: "**/taxes/**",
      folder: true,
      inDependency: false,
      path: expect.stringMatching(/a\/b\/c\/d\/e\/f\/taxes$/),
    });
  });

  it.each([
    ["~/**/private/**", ["x", "private"]],
    ["~/proj/*/private/**", ["x", "private"]],
    ["**/2026.txt", ["x", "2026.txt"]],
  ])("follows the wildcard in %s and no further", async (rule, names) => {
    folder("x", "deeper", "public");
    const rules = policy(rule);
    expect(await rules.findCustomExcludedUnder(workspace, { until: later() })).toEqual({
      places: [],
      complete: true,
    });
    folder(...names);

    const found = await rules.findCustomExcludedUnder(workspace, { until: later() });
    expect(found.places.map((place) => place.pattern)).toEqual([rule]);
    // A folder beside it has nothing private in it.
    expect(
      (await rules.findCustomExcludedUnder(join(workspace, "src"), { until: later() })).places,
    ).toEqual([]);
  });

  it("is given with its name as it is on disk", async () => {
    folder("Docs", "Taxes");
    const rules = policy("**/taxes/**", { caseInsensitivePaths: true });
    const { places } = await rules.findCustomExcludedUnder(workspace, { until: later() });
    expect(places).toHaveLength(1);
    expect(places[0]?.path).toMatch(/\/docs\/taxes$/);
    expect(places[0]?.written).toMatch(/\/Docs\/Taxes$/);
  });

  // Making a link takes a right on Windows that not every account has.
  it.skipIf(process.platform === "win32")(
    "is looked for behind links only for what goes through them",
    async () => {
      const outside = join(home, "elsewhere");
      mkdirSync(join(outside, "taxes"), { recursive: true });
      symlinkSync(outside, join(workspace, "src", "link"));
      symlinkSync(workspace, join(outside, "back"));
      const rules = policy("**/taxes/**");
      const look = (
        followsLinks: boolean,
      ): ReturnType<ExclusionPolicy["findCustomExcludedUnder"]> =>
        rules.findCustomExcludedUnder(workspace, { until: later(), followsLinks });
      expect(await look(false)).toEqual({ places: [], complete: true });
      const { places } = await look(true);
      expect(places).toHaveLength(1);
      expect(places[0]?.path).toMatch(/\/taxes$/);
      // One that is a link itself is a private place like any other.
      symlinkSync(outside, join(workspace, "taxes"));

      expect((await look(false)).places).toHaveLength(1);
      // Two that lead to one another are not gone round for ever.
      const none = await policy("**/nowhere/**").findCustomExcludedUnder(workspace, {
        until: later(),
        followsLinks: true,
      });
      expect(none).toEqual({ places: [], complete: true });
    },
  );

  it("is told of a file by its name alone, which need not be on disk", () => {
    const placeOf = policy("**/taxes/**").privateNamesBelow(workspace);
    expect(placeOf?.("a/b/taxes/2026.txt")).toMatchObject({
      below: "a/b/taxes",
      place: { pattern: "**/taxes/**", folder: true },
    });
    expect(placeOf?.("a/b/taxes.txt")).toBeNull();
    const spelledOut = policy("a/taxes/**").privateNamesBelow(workspace);
    expect(spelledOut?.("a/taxes/2026.txt")).toMatchObject({ below: "a/taxes" });
    expect(spelledOut?.("b/a/taxes/2026.txt")).toBeNull();
    // A rule about another folder never names anything there.
    expect(policy("~/other/*/taxes/**").privateNamesBelow(workspace)).toBeNull();
  });

  it("is told apart when a package manager put it there, and from the names of branches", async () => {
    folder("node_modules", "pkg", "taxes");
    folder(".git", "refs", "heads", "taxes", "fix");
    const { places } = await policy("**/taxes/**").findCustomExcludedUnder(workspace, {
      until: later(),
    });
    expect(
      places.map((place) => [place.inDependency, place.path.includes("node_modules")]),
    ).toEqual([[true, true]]);
  });

  it("is unknown, and not nothing, when the time or the number of entries runs out", async () => {
    manyPackages();
    const hurried = policy("**/taxes/**");
    expect(await hurried.findCustomExcludedUnder(workspace, { until: 0 })).toMatchObject({
      places: [],
      complete: false,
    });
    const small = policy("**/taxes/**", { folderSearch: { maxEntries: 500 } });
    expect(await small.findCustomExcludedUnder(workspace, { until: later() })).toMatchObject({
      places: [],
      complete: false,
    });
    // One that was met before that is still a certain answer.
    folder("taxes");
    const { places } = await small.findCustomExcludedUnder(workspace, { until: later() });
    expect(places).toHaveLength(1);
  });

  it("is seen at once whoever made it, also in a folder that was looked at long ago", async () => {
    folder("node_modules", "pkg", "dist");
    folder("other", "deep");
    // Only a folder that has not changed for a while is not read again.
    const old = new Date(Date.now() - 60_000);
    for (const dir of [["node_modules", "pkg"], ["node_modules"], ["other", "deep"], ["other"]]) {
      utimesSync(join(workspace, ...dir), old, old);
    }
    const rules = policy("**/taxes/**");
    const look = async (): Promise<string[]> => {
      const { places } = await rules.findCustomExcludedUnder(workspace, { until: later() });
      return places.map(({ written }) => written.slice(workspace.length + 1));
    };
    expect(await look()).toEqual([]);
    expect(await look()).toEqual([]);
    folder("node_modules", "pkg", "taxes");
    expect(await look()).toEqual(["node_modules/pkg/taxes"]);
    folder("other", "deep", "taxes");
    expect(await look()).toEqual(["other/deep/taxes"]);
    rmSync(join(workspace, "other", "deep", "taxes"), { recursive: true });
    rmSync(join(workspace, "node_modules", "pkg", "taxes"), { recursive: true });
    expect(await look()).toEqual([]);
  });

  it("is looked up again once the rules or the files may have changed", async () => {
    const rules = policy("**/taxes/**");
    const look = async (): Promise<number> =>
      (await rules.findCustomExcludedUnder(workspace, { until: later() })).places.length;
    expect(await look()).toBe(0);
    folder("other", "taxes");
    folder("other", "receipts");
    expect(await look()).toBe(1);
    rules.addRule({ paths: ["**/receipts/**"], urls: [], apps: [] });
    expect(await look()).toBe(2);
  });
});

// What cmd.exe makes of these lines is another matter.
const onPosix = process.platform !== "win32";

describe.skipIf(!onPosix)("a command over a whole project, with a rule such as **/taxes/**", () => {
  const judge = (command: string, rules: ExclusionPolicy): ReturnType<typeof toolVerdict> => {
    const context: PolicyContext = { workspace, home, exclusionPolicy: rules };
    return toolVerdict(TOOLS.runCommand, { command, why: "t" }, context);
  };
  const WHOLE = ["grep -rn TODO .", "git diff", "git log -p -3", "find . -name '*.ts'"];

  it("is judged as without the rule when no such folder is there", async () => {
    manyPackages();
    folder(".git");
    const none = new ExclusionPolicy({ home, workspace });
    for (const command of [...WHOLE, "rm -rf node_modules", "tar czf ../proj.tgz ."]) {
      expect(await judge(command, policy("**/taxes/**")), command).toEqual(
        await judge(command, none),
      );
    }
  }, 60_000);

  it("is refused when it is in the project, and asked about when it is in a package", async () => {
    folder("node_modules", "pkg", "taxes");
    for (const command of ["grep -rn TODO .", "rm -rf node_modules"]) {
      expect(await judge(command, policy("**/taxes/**")), command).toMatchObject({
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: expect.stringContaining("pkg/taxes"),
      });
    }
    // Git shows nothing of a folder it is told to ignore.
    execFileSync("git", ["init", "-q"], { cwd: workspace });
    writeFileSync(join(workspace, ".gitignore"), "node_modules/\n");
    expect(await judge("git diff", policy("**/taxes/**"))).toEqual({ decision: "allow" });
    writeFileSync(join(folder("mine", "taxes"), "2026.txt"), "x\n");
    commitAll();
    writeFileSync(join(workspace, "mine", "taxes", "2026.txt"), "y\n");
    for (const command of WHOLE) {
      await expect(judge(command, policy("**/taxes/**")), command).rejects.toThrow(
        'includes excluded path "**/taxes/**"',
      );
    }
  });

  it("is asked about when not all of the project could be looked at", async () => {
    manyPackages();
    const rules = policy("**/taxes/**", { folderSearch: { maxEntries: 100 } });
    expect(await judge("grep -rn TODO .", rules)).toMatchObject({
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: expect.stringContaining('Not everything in "proj" could be checked'),
    });
    expect(await judge("grep -rn TODO src", rules)).toEqual({ decision: "allow" });
  });

  it("sees a private folder made since the last command", async () => {
    const rules = policy("**/taxes/**");
    expect(await judge("grep -rn TODO .", rules)).toEqual({ decision: "allow" });
    folder("x", "taxes");
    await expect(judge("grep -rn TODO .", rules)).rejects.toThrow("excluded path");
  });
});
