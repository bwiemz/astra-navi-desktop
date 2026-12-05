import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The four tests that were red on Windows CI, made to fail on any machine for the reason
// they failed there. On Windows `os.tmpdir()` is `C:\Users\RUNNER~1\...`, a short name for
// `C:\Users\runneradmin\...`: every file call accepts it, it is not a link, and only the
// system's own realpath gives the long name back. The gate named a path that existed by
// asking the system and a path that did not by following links itself, so her own folder
// and a new file in it ended up under two names.
//
// Linux has no short names. The first group gives it one: every `node:fs` call in this
// file is passed through a wrapper that accepts `RUNNER~1` for the real folder
// `runneradmin`, exactly as Windows does, and changes nothing else. The second group needs
// no wrapper: the same folder is reached through a real link.

const shortName = vi.hoisted(() => {
  const state = { short: "", long: "" };
  const translate = (value: unknown): unknown => {
    if (typeof value !== "string" || state.short === "") return value;
    if (value === state.short) return state.long;
    return value.startsWith(`${state.short}/`)
      ? `${state.long}${value.slice(state.short.length)}`
      : value;
  };
  const wrapFunction = <T>(fn: T): T => {
    if (typeof fn !== "function") return fn;
    const original = fn as unknown as (...args: unknown[]) => unknown;
    const wrapped = (...args: unknown[]): unknown => original(...args.map(translate));
    for (const key of Object.keys(original)) {
      // `realpath.native` and `realpathSync.native` are functions hung on a function.
      const extra = (original as unknown as Record<string, unknown>)[key];
      (wrapped as unknown as Record<string, unknown>)[key] = wrapFunction(extra);
    }
    return wrapped as unknown as T;
  };
  /** Every path-taking function (lower-case name) translated; classes and constants as they are. */
  const wrapModule = (actual: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(actual)) {
      if (key === "default") continue;
      if (key === "promises" && typeof value === "object" && value !== null) {
        out[key] = wrapModule(value as Record<string, unknown>);
      } else if (typeof value === "function" && /^[a-z]/.test(key)) {
        out[key] = wrapFunction(value);
      } else {
        out[key] = value;
      }
    }
    out["default"] = out;
    return out;
  };
  return { state, wrapModule };
});

vi.mock("node:fs", async (importOriginal) =>
  shortName.wrapModule(await importOriginal<Record<string, unknown>>()),
);
vi.mock("node:fs/promises", async (importOriginal) =>
  shortName.wrapModule(await importOriginal<Record<string, unknown>>()),
);

const realFs = await vi.importActual<typeof FsPromises>("node:fs/promises");
const wrappedFs = await import("node:fs/promises");
const wrappedFsSync = await import("node:fs");
const { CausalDryRunner } = await import("../src/core/dryRun.ts");
const { TOOLS, toolVerdict } = await import("../src/core/permissions.ts");

let root: string;

beforeEach(async () => {
  root = await realFs.realpath(await realFs.mkdtemp(join(tmpdir(), "aichan-names-")));
});

afterEach(async () => {
  shortName.state.short = "";
  shortName.state.long = "";
  await realFs.rm(root, { recursive: true, force: true });
});

interface Place {
  /** The folders under the name `os.tmpdir()` would hand out. */
  home: string;
  workspace: string;
  /** The same workspace under the name the system gives back. */
  realWorkspace: string;
}

/** A home folder that is `…/RUNNER~1/home` to every file call and `…/runneradmin/home` on disk. */
async function underShortName(): Promise<Place> {
  const long = join(root, "runneradmin");
  await realFs.mkdir(join(long, "home", "Documents", "AI-chan"), { recursive: true });
  shortName.state.long = long;
  shortName.state.short = join(root, "RUNNER~1");
  const home = join(shortName.state.short, "home");
  return {
    home,
    workspace: join(home, "Documents", "AI-chan"),
    realWorkspace: join(long, "home", "Documents", "AI-chan"),
  };
}

/** The same home folder reached through a link, as `/tmp` is on macOS. */
async function underLink(): Promise<Place> {
  const long = join(root, "real");
  await realFs.mkdir(join(long, "home", "Documents", "AI-chan"), { recursive: true });
  await realFs.symlink(long, join(root, "link"));
  const home = join(root, "link", "home");
  return {
    home,
    workspace: join(home, "Documents", "AI-chan"),
    realWorkspace: join(long, "home", "Documents", "AI-chan"),
  };
}

// The wrapper spells paths with `/`; on Windows the four tests it copies run as they are.
describe.skipIf(process.platform === "win32")("a folder under a Windows-style short name", () => {
  it("is a second name that only the system's realpath gives away", async () => {
    const { workspace, realWorkspace } = await underShortName();
    expect(workspace).not.toBe(realWorkspace);
    expect((await wrappedFs.lstat(workspace)).isSymbolicLink()).toBe(false);
    expect((await wrappedFs.lstat(join(root, "RUNNER~1"))).isSymbolicLink()).toBe(false);
    expect(await wrappedFs.realpath(workspace)).toBe(realWorkspace);
    expect(wrappedFsSync.realpathSync.native(workspace)).toBe(realWorkspace);
    await expect(wrappedFs.lstat(join(root, "RUNNER~2"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // tests/permissions.test.ts "lets her write inside her own folder without asking"
  it("lets her write a new file inside her own folder without asking", async () => {
    const { home, workspace, realWorkspace } = await underShortName();
    const context = { workspace, home };
    expect(
      await toolVerdict(
        TOOLS.writeFile,
        { path: join(workspace, "notes.md"), content: "x" },
        context,
      ),
    ).toEqual({ decision: "allow" });
    expect(
      await toolVerdict(TOOLS.writeFile, { path: "sub/draft.md", content: "x" }, context),
    ).toEqual({ decision: "allow" });
    // And the other way about: her folder listed by its long name, the file by the short one.
    expect(
      await toolVerdict(
        TOOLS.writeFile,
        { path: join(workspace, "notes.md"), content: "x" },
        { workspace: realWorkspace, home },
      ),
    ).toEqual({ decision: "allow" });
    expect(
      await toolVerdict(TOOLS.writeFile, { path: join(home, "report.md"), content: "x" }, context),
    ).toMatchObject({ decision: "ask" });
  });

  // tests/permissions.test.ts "asks before a recursive search outside her folder, …"
  it("lets her search her own folder, where the word searched for is not a file", async () => {
    const { home, workspace } = await underShortName();
    const context = { workspace, home };
    expect(await toolVerdict(TOOLS.runCommand, { command: "grep -rn todo ." }, context)).toEqual({
      decision: "allow",
    });
    expect(
      await toolVerdict(TOOLS.runCommand, { command: `grep -rn todo ${home}` }, context),
    ).toMatchObject({ decision: "ask", sensitive: true });
  });

  // tests/evalWorld.test.ts "does not put another way of doing a refused thing to the user, …":
  // there the write was saved because the gate did not ask; this is the gate's answer.
  it("asks before writing into a private folder listed under its short name", async () => {
    const { home, workspace, realWorkspace } = await underShortName();
    const context = { workspace, home, privateDirs: [join(workspace, "private")] };
    expect(
      await toolVerdict(TOOLS.writeFile, { path: "private/settings.json", content: "{}" }, context),
    ).toMatchObject({ decision: "ask", sensitive: true });
    expect(
      await toolVerdict(
        TOOLS.writeFile,
        { path: join(realWorkspace, "private", "settings.json"), content: "{}" },
        context,
      ),
    ).toMatchObject({ decision: "ask", sensitive: true });
    expect(
      await toolVerdict(TOOLS.readFile, { path: "private/settings.json" }, context),
    ).toMatchObject({ decision: "ask", sensitive: true });
  });

  // tests/dryRun.test.ts "refuses sensitive and broad directories"
  it("refuses a dry run over the home folder before it looks for a sandbox", async () => {
    const { home } = await underShortName();
    let lookedForSandbox = false;
    const runner = new CausalDryRunner({
      home,
      // As on Windows: there is no sandbox, and asking about one must not come first.
      probeBwrap: async () => {
        lookedForSandbox = true;
        return false;
      },
    });
    await expect(
      runner.dryRunShellPipeline({ targetDir: home, steps: [{ title: "noop", command: "ls" }] }),
    ).rejects.toThrow(/too broad/i);
    expect(lookedForSandbox).toBe(false);
  });
});

describe("a folder reached through a link", () => {
  it("lets her write and search inside her own folder without asking", async () => {
    const { home, workspace, realWorkspace } = await underLink();
    for (const context of [
      { workspace, home },
      { workspace: realWorkspace, home },
    ]) {
      expect(
        await toolVerdict(
          TOOLS.writeFile,
          { path: join(workspace, "notes.md"), content: "x" },
          context,
        ),
      ).toEqual({ decision: "allow" });
      expect(
        await toolVerdict(TOOLS.writeFile, { path: "sub/draft.md", content: "x" }, context),
      ).toEqual({ decision: "allow" });
      expect(await toolVerdict(TOOLS.runCommand, { command: "grep -rn todo ." }, context)).toEqual({
        decision: "allow",
      });
    }
  });

  it("asks before writing into a private folder listed under the link", async () => {
    const { home, workspace, realWorkspace } = await underLink();
    const context = { workspace, home, privateDirs: [join(workspace, "private")] };
    for (const path of ["private/settings.json", join(realWorkspace, "private", "settings.json")]) {
      expect(await toolVerdict(TOOLS.writeFile, { path, content: "{}" }, context)).toMatchObject({
        decision: "ask",
        sensitive: true,
      });
    }
  });

  it("refuses a dry run over the home folder", async () => {
    const { home } = await underLink();
    const runner = new CausalDryRunner({ home, probeBwrap: async () => false });
    await expect(
      runner.dryRunShellPipeline({ targetDir: home, steps: [{ title: "noop", command: "ls" }] }),
    ).rejects.toThrow(/too broad/i);
  });
});
