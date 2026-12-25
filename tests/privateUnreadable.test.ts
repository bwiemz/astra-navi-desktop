import { execFileSync } from "node:child_process";
import type * as FileSystem from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Paths that cannot be looked up: in a folder of another account, through links that go round in
 * a circle, or longer than any there is. Whatever is said of a command, the look never fails.
 */

/** Root may look into any folder, so the refusal is made here: for what is in `locked`. */
vi.mock("node:fs", async (original) => {
  const real = await original<typeof FileSystem>();
  const refusing = <F extends (path: never, ...rest: never[]) => unknown>(look: F): F =>
    ((path: never, ...rest: never[]) => {
      if (!/[\\/]locked[\\/]/.test(String(path))) return look(path, ...rest);
      throw Object.assign(new Error(`EACCES: permission denied, '${String(path)}'`), {
        code: "EACCES",
      });
    }) as F;
  const guarded = {
    lstatSync: refusing(real.lstatSync),
    statSync: refusing(real.statSync),
    readFileSync: refusing(real.readFileSync),
  };
  return { ...real, ...guarded, default: { ...real, ...guarded } };
});

const { ExclusionPolicy } = await import("../src/core/exclusionPolicy.ts");
const { checkToolCallExclusions } = await import("../src/core/permissions/exclusionCheck.ts");
const { lookUp } = await import("../src/core/permissions/reach/onDisk.ts");

let home = "";
let workspace = "";

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "astra-unreadable-")));
  workspace = join(home, "ws");
  for (const folder of ["docs", "taxes", "locked/data"]) {
    mkdirSync(join(workspace, folder), { recursive: true });
  }
  writeFileSync(join(workspace, "docs/a.md"), "doc\n");
  writeFileSync(join(workspace, "taxes/2026.txt"), "SSN\n");
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  execFileSync("git", ["add", "."], { cwd: workspace });
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

const LONG = ["b".repeat(255), "b".repeat(256), "b/".repeat(2_100)];

describe("what cannot be looked up", () => {
  it("is not known, or nothing where no program could open it", () => {
    expect(lookUp(workspace)).toBe("folder");
    expect(lookUp(join(workspace, "docs/a.md"))).toBe("file");
    expect(lookUp(join(workspace, "nope"))).toBe("nothing");
    expect(lookUp(join(workspace, "docs/a.md/x"))).toBe("nothing");
    expect(lookUp(join(workspace, "locked/data"))).toBe("unknown");
    for (const name of LONG) expect(lookUp(join(workspace, name))).toBe("nothing");
  });

  // Making a link takes a right on Windows that not every account has.
  it.skipIf(process.platform === "win32")("is no folder when links go round in a circle", () => {
    symlinkSync("loop", join(workspace, "loop"));
    expect(lookUp(join(workspace, "loop"))).toBe("nothing");
    expect(lookUp(join(workspace, "loop/x"))).toBe("nothing");
    expect(lookUp(join(workspace, "loop"), false)).toBe("file");
  });

  it.skipIf(process.platform === "win32")("does not end the check of a command", async () => {
    const answer = async (command: string): Promise<string> => {
      const exclusionPolicy = new ExclusionPolicy({ home, workspace });
      exclusionPolicy.addRule({ paths: ["taxes/**"], urls: [], apps: [] });
      const context = { workspace, home, exclusionPolicy };
      const input = { command, why: "t" };
      try {
        const doubt = await checkToolCallExclusions("run_command", input, context, 60_000);
        return doubt?.notice ?? "nothing";
      } catch (error) {
        expect(error, command).toMatchObject({ code: "EXCLUSION_BLOCKED" });
        return "refused";
      }
    };
    for (const place of ["locked/data", "loop", ...LONG]) {
      for (const command of [
        `cd ${place} && ls`,
        `(cd ${place}; cat x.log)`,
        `env -C ${place} ls`,
        `git -C ${place} status`,
        `git log ${place}`,
        `git diff -- ${place}/f`,
        `echo hi > note.txt; . ${place}/env`,
      ]) {
        expect(await answer(command), command.slice(0, 60)).not.toBe("refused");
      }
      for (const command of [
        `cd ${place}; grep -r SSN ${workspace}`,
        `git grep SSN; cat ${place}/x`,
      ]) {
        expect(await answer(command), command.slice(0, 60)).toBe("refused");
      }
    }
  });
});
