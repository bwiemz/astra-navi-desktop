import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readLogLine } from "../src/core/theseTwo/unrealLogLine";
import { readGitBranch } from "../src/core/gitBranch";
import {
  gitFileUncommitted,
  gitGrepFixed,
  gitHead,
  gitRepoRoot,
  gitShowHead,
} from "../src/core/gitReadOnly";
import {
  type AnchorDeps,
  anchorCode,
  anchorLog,
  linesHash,
  parseUnifiedDiffSelection,
  readFileCapped,
  recheck,
} from "../src/core/theseTwo/anchor";
import type { FileAnchor, LogAnchor, Mark } from "../src/core/theseTwo/types";
import { testLimit } from "./helpers/testLimit";

let root = "";
let repo = "";
let realRepo = "";
let logsDir = "";
const dates = {
  GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
};

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      ...args,
    ],
    {
      cwd,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...dates },
      stdio: "ignore",
    },
  );
}

const SOURCE = [
  "#include <iostream>",
  "",
  "int computeTotalDamage(int base, int bonus) {",
  "  int total = base + bonus;",
  "  return total * 2;",
  "}",
  "",
  "void registerHandlers(Registry& registry) {",
  "  registry.add(handleOverlapEvent);",
  "}",
];

function deps(over: Partial<AnchorDeps> = {}): AnchorDeps {
  return {
    repos: async () => [repo],
    unrealProject: () => ({ projectName: "Shooter", projectDir: repo, logsDir }),
    readBranch: async (dir) => {
      const b = await readGitBranch(dir);
      if (b === null) return null;
      return "branch" in b ? b.branch : `detached:${b.detached}`;
    },
    readFile: readFileCapped,
    readLogLine,
    git: {
      root: gitRepoRoot,
      head: gitHead,
      grep: gitGrepFixed,
      uncommitted: gitFileUncommitted,
      showHead: gitShowHead,
    },
    ...over,
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "anchor-"));
  repo = join(root, "repo");
  logsDir = join(root, "Saved", "Logs");
  mkdirSync(repo);
  realRepo = realpathSync.native(repo);
  writeFileSync(join(root, "Shooter.uproject"), "{}\n");
  mkdirSync(logsDir, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "game.cpp"), `${SOURCE.join("\n")}\n`);
  writeFileSync(join(repo, "other.cpp"), "// nothing of interest here\n");
  git(repo, "add", ".");
  git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "one");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function reset(): void {
  writeFileSync(join(repo, "game.cpp"), `${SOURCE.join("\n")}\n`);
}

describe("linesHash and diff parsing", () => {
  it("CRLF in the file and in the captured text hash the same", () => {
    expect(linesHash(["a  ", "b\r"])).toBe(linesHash(["a", "b"]));
    expect(linesHash(["a", "b"])).not.toBe(linesHash(["a", "c"]));
  });

  it("parses a unified diff selection", () => {
    const d = parseUnifiedDiffSelection(
      [
        "--- a/x.cpp",
        "+++ b/src/x.cpp",
        "@@ -3,2 +7,3 @@ void f()",
        " keep",
        "-old",
        "+new",
        "+new2",
      ].join("\n"),
    );
    expect(d).toEqual({
      file: "src/x.cpp",
      newStart: 7,
      added: ["new", "new2"],
      removed: ["old"],
      context: ["keep"],
    });
  });

  it("plain code is all context with no file", () => {
    const d = parseUnifiedDiffSelection("int a = 1;\nint b = 2;");
    expect(d.file).toBeNull();
    expect(d.newStart).toBeNull();
    expect(d.context).toEqual(["int a = 1;", "int b = 2;"]);
  });
});

describe("anchorCode", () => {
  it(
    "a diff with +++ and @@ lines anchors to that file and line without searching",
    async () => {
      reset();
      let grepped = 0;
      const d = deps({
        git: {
          root: gitRepoRoot,
          head: gitHead,
          grep: async (...a) => {
            grepped++;
            return gitGrepFixed(...a);
          },
          uncommitted: gitFileUncommitted,
          showHead: gitShowHead,
        },
      });
      const text = [
        "--- a/game.cpp",
        "+++ b/game.cpp",
        "@@ -3,2 +4,2 @@",
        "   int total = base + bonus;",
        "+  return total * 2;",
      ].join("\n");
      const a = await anchorCode(text, d);
      expect(grepped).toBe(0);
      expect(a).toMatchObject({
        kind: "file",
        shownPath: "game.cpp",
        startLine: 4,
        endLine: 5,
        side: "new",
      });
      expect(a?.path).toBe(join(realRepo, "game.cpp"));
      expect(a?.linesHash).toBe(linesHash(SOURCE.slice(3, 5)));
    },
    testLimit(30_000),
  );

  it(
    "a selection without diff headers is found by its longest line of 12 characters or more",
    async () => {
      reset();
      const a = await anchorCode("  int total = base + bonus;\n  return total * 2;\n", deps());
      expect(a).toMatchObject({ startLine: 4, endLine: 5, side: "new", shownPath: "game.cpp" });
      expect(a?.linesHash).toBe(linesHash(SOURCE.slice(3, 5)));
    },
    testLimit(30_000),
  );

  it(
    "only removed lines are anchored in HEAD with side removed",
    async () => {
      reset();
      writeFileSync(join(repo, "game.cpp"), "changed\n"); // working tree no longer has the lines
      const a = await anchorCode("-  int total = base + bonus;\n-  return total * 2;", deps());
      expect(a).toMatchObject({ side: "removed", startLine: 4, endLine: 5, uncommitted: true });
      reset();
    },
    testLimit(30_000),
  );

  it(
    "revision: branch, short commit and uncommitted are filled",
    async () => {
      reset();
      const clean = (await anchorCode("  registry.add(handleOverlapEvent);", deps())) as FileAnchor;
      expect(clean.branch).toBe("main");
      expect(clean.commit).toMatch(/^[0-9a-f]{4,}$/);
      expect(clean.uncommitted).toBe(false);
      writeFileSync(join(repo, "game.cpp"), `// edit\n${SOURCE.join("\n")}\n`);
      const dirty = (await anchorCode("  registry.add(handleOverlapEvent);", deps())) as FileAnchor;
      expect(dirty.uncommitted).toBe(true);
      expect(dirty.startLine).toBe(10);
      reset();
    },
    testLimit(30_000),
  );

  it(
    "nothing found gives null",
    async () => {
      expect(await anchorCode("this line is nowhere in the repository", deps())).toBeNull();
      expect(await anchorCode("short", deps())).toBeNull();
      expect(await anchorCode("two\nlines of text that do not exist", deps())).toBeNull();
    },
    testLimit(30_000),
  );

  it(
    "several hits are settled by the whole selection, and none confirmed gives null",
    async () => {
      writeFileSync(
        join(repo, "dup.cpp"),
        [
          "first alpha",
          "shared line of code here",
          "tail one",
          "shared line of code here",
          "tail two",
          "",
        ].join("\n"),
      );
      git(repo, "add", "dup.cpp");
      const ok = await anchorCode("shared line of code here\ntail two", deps());
      expect(ok).toMatchObject({ shownPath: "dup.cpp", startLine: 4, endLine: 5 });
      const none = await anchorCode("shared line of code here\nnot following it", deps());
      expect(none).toBeNull();
      git(repo, "rm", "-q", "-f", "dup.cpp");
    },
    testLimit(30_000),
  );

  it(
    "an IDE hint anchors directly, with unsaved and version kept",
    async () => {
      reset();
      const a = await anchorCode("  int total = base + bonus;", deps(), {
        file: join(repo, "game.cpp"),
        startLine: 4,
        endLine: 4,
        documentVersion: 7,
        unsaved: false,
      });
      expect(a).toMatchObject({ startLine: 4, endLine: 4, documentVersion: 7, unsaved: false });
      expect(a?.linesHash).toBe(linesHash([SOURCE[3] ?? ""]));
    },
    testLimit(30_000),
  );

  it("a file over 5 MB is not anchorable", async () => {
    const big = join(root, "big.txt");
    writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1, 97));
    expect(statSync(big).size).toBeGreaterThan(5 * 1024 * 1024);
    await expect(readFileCapped(big)).rejects.toThrow();
  });
});

describe("recheck", () => {
  async function markOf(text: string): Promise<Mark> {
    const anchor = await anchorCode(text, deps());
    return {
      label: "A",
      route: "clipboard",
      source: "test",
      text,
      takenAt: 0,
      windowRect: null,
      textRect: null,
      anchor,
      stale: null,
    };
  }

  it(
    "lines moved within 200 lines are reported moved, with from and to; beyond 200: gone",
    async () => {
      reset();
      const m = await markOf("  int total = base + bonus;\n  return total * 2;");
      expect(await recheck(m, deps())).toEqual({ stale: null });
      writeFileSync(join(repo, "game.cpp"), `${"// pad\n".repeat(11)}${SOURCE.join("\n")}\n`);
      expect(await recheck(m, deps())).toEqual({ stale: { moved: { from: 4, to: 15 } } });
      writeFileSync(join(repo, "game.cpp"), `${"// pad\n".repeat(250)}${SOURCE.join("\n")}\n`);
      expect(await recheck(m, deps())).toEqual({ stale: { gone: true } });
      reset();
    },
    testLimit(30_000),
  );

  it(
    "a different branch is reported as a branch change",
    async () => {
      reset();
      const m = await markOf("  registry.add(handleOverlapEvent);");
      git(repo, "checkout", "-q", "-b", "feature");
      try {
        expect(await recheck(m, deps())).toEqual({
          stale: { branch: { was: "main", now: "feature" } },
        });
      } finally {
        git(repo, "checkout", "-q", "main");
      }
    },
    testLimit(30_000),
  );

  it("a file that vanished is gone", async () => {
    reset();
    const m = await markOf("  registry.add(handleOverlapEvent);");
    const anchor = m.anchor as FileAnchor;
    const gone = { ...m, anchor: { ...anchor, path: join(repo, "missing.cpp") } };
    expect(await recheck(gone, deps())).toEqual({ stale: { gone: true } });
  });

  it("a changed document version alone is not staleness", async () => {
    reset();
    const m = await markOf("  registry.add(handleOverlapEvent);");
    const anchor = m.anchor as FileAnchor;
    const bumped = { ...m, anchor: { ...anchor, documentVersion: 99 } };
    expect(await recheck(bumped, deps())).toEqual({ stale: null });
  });
});

describe("logs", () => {
  const WARN = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Overlap handler missing";
  const FILLER = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";

  it(
    "a log line is anchored to its line in Saved/Logs",
    async () => {
      writeFileSync(join(logsDir, "Shooter.log"), `${FILLER}\n${WARN}\n`);
      const a = await anchorLog(WARN, deps());
      expect(a).toMatchObject({
        kind: "log",
        shownName: "Shooter.log",
        line: 2,
        category: "LogShooter",
        verbosity: "Warning",
        frame: 42,
      });
      expect(a?.lineHash).toBe(linesHash([WARN]));
    },
    testLimit(30_000),
  );

  it("with no active project a hint into a derivable Saved/Logs still anchors; no hint gives null", async () => {
    const file = join(logsDir, "ide.log");
    writeFileSync(file, `${FILLER}\n${WARN}\n`);
    const none = deps({ unrealProject: () => null });
    expect(await anchorLog(WARN, none)).toBeNull();
    expect(await anchorLog(WARN, none, { file, line: 2 })).toMatchObject({
      line: 2,
      path: file,
      category: "LogShooter",
    });
    const a = await anchorLog(WARN, deps(), { file, line: 2 });
    expect(a).toMatchObject({ line: 2, path: file, category: "LogShooter" });
    rmSync(file);
  });

  it(
    "a log larger than 5 MB is anchored and re-checked",
    async () => {
      const filler = Array.from({ length: 60_000 }, (_, i) => {
        const sec = String(i % 60).padStart(2, "0");
        return `[2026.12.15-15.00.${sec}:000][${i % 999}]LogInit: Display: padding line number ${i} with some extra text to take space`;
      });
      writeFileSync(join(logsDir, "Shooter.log"), `${filler.join("\n")}\n${WARN}\n`);
      expect(statSync(join(logsDir, "Shooter.log")).size).toBeGreaterThan(5 * 1024 * 1024);
      const a = (await anchorLog(WARN, deps())) as LogAnchor;
      expect(a).toMatchObject({ line: 60_001, category: "LogShooter" });
      expect(a.lineHash).toBe(linesHash([WARN]));
      const mark: Mark = {
        label: "A",
        route: "clipboard",
        source: "Unreal log",
        text: WARN,
        takenAt: 0,
        windowRect: null,
        textRect: null,
        anchor: a,
        stale: null,
      };
      expect(await recheck(mark, deps())).toEqual({ stale: null });
    },
    testLimit(60_000),
  );

  it(
    "a rotated log line is followed into the backup without asking",
    async () => {
      writeFileSync(join(logsDir, "Shooter.log"), `${FILLER}\n${WARN}\n`);
      const anchor = (await anchorLog(WARN, deps())) as LogAnchor;
      const mark: Mark = {
        label: "B",
        route: "clipboard",
        source: "Unreal log",
        text: WARN,
        takenAt: 0,
        windowRect: null,
        textRect: null,
        anchor,
        stale: null,
      };
      expect(await recheck(mark, deps())).toEqual({ stale: null });
      // the editor restarted: the old file became a backup, the new one starts fresh
      const backup = join(logsDir, "Shooter-backup-2026.12.15-16.10.00.log");
      writeFileSync(backup, readFileSync(join(logsDir, "Shooter.log")));
      writeFileSync(join(logsDir, "Shooter.log"), `${FILLER}\n`);
      const r = await recheck(mark, deps());
      expect(r.stale).toBeNull();
      expect(r.followed).toMatchObject({ path: backup, line: 2 });
      // and when it is nowhere
      rmSync(backup);
      expect(await recheck(mark, deps())).toEqual({ stale: { gone: true } });
    },
    testLimit(30_000),
  );
});

describe("round 1: diff pastes", () => {
  const ctx = (i: number): string => ` ${SOURCE[i] ?? ""}`;

  it(
    "a full git diff paste anchors only the hunk's new side, not the preamble",
    async () => {
      reset();
      const text = [
        "diff --git a/game.cpp b/game.cpp",
        "index 1234567..89abcde 100644",
        "--- a/game.cpp",
        "+++ b/game.cpp",
        "@@ -4,2 +4,2 @@",
        ctx(3),
        "-  return total;",
        "+  return total * 2;",
        "\\ No newline at end of file",
      ].join("\n");
      const a = await anchorCode(text, deps());
      expect(a).toMatchObject({ startLine: 4, endLine: 5, shownPath: "game.cpp" });
      expect(a?.linesHash).toBe(linesHash(SOURCE.slice(3, 5)));
    },
    testLimit(30_000),
  );

  it(
    "only the first hunk of the first file is anchored",
    async () => {
      reset();
      const text = [
        "--- a/game.cpp",
        "+++ b/game.cpp",
        "@@ -4,2 +4,2 @@",
        ctx(3),
        ctx(4),
        "@@ -8,1 +8,1 @@",
        ctx(7),
        "diff --git a/other.cpp b/other.cpp",
        "--- a/other.cpp",
        "+++ b/other.cpp",
        "@@ -1 +1 @@",
        "+// nothing of interest here",
      ].join("\n");
      const a = await anchorCode(text, deps());
      expect(a).toMatchObject({ startLine: 4, endLine: 5, shownPath: "game.cpp" });
    },
    testLimit(30_000),
  );

  it(
    "a blank line inside a hunk is context even without its leading space",
    async () => {
      reset();
      const text = ["--- a/game.cpp", "+++ b/game.cpp", "@@ -6,3 +6,3 @@", ctx(5), "", ctx(7)].join(
        "\n",
      );
      const a = await anchorCode(text, deps());
      expect(a).toMatchObject({ startLine: 6, endLine: 8 });
    },
    testLimit(30_000),
  );

  it(
    "a header path that does not resolve, or a wrong start line, falls back to grep",
    async () => {
      reset();
      const body = [ctx(3), ctx(4)];
      const nope = ["+++ b/nope/game.cpp", "@@ -4,2 +4,2 @@", ...body].join("\n");
      expect(await anchorCode(nope, deps())).toMatchObject({ startLine: 4, endLine: 5 });
      const wrong = ["+++ b/game.cpp", "@@ -1,2 +1,2 @@", ...body].join("\n");
      expect(await anchorCode(wrong, deps())).toMatchObject({ startLine: 4, endLine: 5 });
    },
    testLimit(30_000),
  );
});

describe("round 1: diffs without headers", () => {
  it(
    "added-only lines are grepped with their markers stripped",
    async () => {
      reset();
      const a = await anchorCode("+  int total = base + bonus;\n+  return total * 2;", deps());
      expect(a).toMatchObject({ startLine: 4, endLine: 5, side: "new" });
    },
    testLimit(30_000),
  );

  it(
    "context, removed and added without headers anchor the merged new side",
    async () => {
      reset();
      const text = `   int total = base + bonus;\n-  return total;\n+  return total * 2;`;
      const a = await anchorCode(text, deps());
      expect(a).toMatchObject({ startLine: 4, endLine: 5, side: "new" });
    },
    testLimit(30_000),
  );

  it(
    "a YAML list that exists in the working tree anchors normally",
    async () => {
      writeFileSync(
        join(repo, "svc.yaml"),
        "items:\n- name: alpha-service\n- name: beta-service\n",
      );
      git(repo, "add", "svc.yaml");
      const a = await anchorCode("- name: alpha-service\n- name: beta-service", deps());
      expect(a).toMatchObject({ shownPath: "svc.yaml", startLine: 2, endLine: 3, side: "new" });
      git(repo, "rm", "-q", "-f", "svc.yaml");
    },
    testLimit(30_000),
  );

  it(
    "a removed-only diff whose lines exist only in HEAD gets side removed",
    async () => {
      writeFileSync(join(repo, "old.cpp"), "legacy cleanup routine call();\nkeep();\n");
      git(repo, "add", "old.cpp");
      git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "old");
      writeFileSync(join(repo, "old.cpp"), "keep();\n");
      const a = await anchorCode("-legacy cleanup routine call();", deps());
      expect(a).toMatchObject({ side: "removed", shownPath: "old.cpp", startLine: 1 });
      git(repo, "rm", "-q", "-f", "old.cpp");
      git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "drop old");
    },
    testLimit(60_000),
  );
});

describe("round 1: paths stay inside the repository", () => {
  it(
    "a header path that climbs out of the repo gives null and reads nothing outside",
    async () => {
      reset();
      writeFileSync(join(root, "outside.txt"), "a secret line of text here\n");
      const read: string[] = [];
      const d = deps({
        readFile: async (f) => {
          read.push(f);
          return readFileCapped(f);
        },
      });
      for (const target of ["../../etc/passwd", "../outside.txt"]) {
        const text = `--- a/x\n+++ b/${target}\n@@ -1 +1 @@\n+a secret line of text here`;
        expect(await anchorCode(text, d)).toBeNull();
      }
      expect(read.filter((f) => !f.startsWith(realRepo))).toEqual([]);
    },
    testLimit(30_000),
  );

  it.skipIf(process.platform === "win32")(
    "a hint reached through a symlink shows a path with no ..",
    async () => {
      mkdirSync(join(repo, "sub"), { recursive: true });
      writeFileSync(join(repo, "sub", "in.cpp"), "int one = 1;\n");
      const link = join(root, "replink");
      symlinkSync(repo, link);
      const a = await anchorCode("int one = 1;", deps(), {
        file: join(link, "sub", "in.cpp"),
        startLine: 1,
        endLine: 1,
        documentVersion: null,
        unsaved: false,
      });
      expect(a?.shownPath).toBe("sub/in.cpp");
      rmSync(join(repo, "sub"), { recursive: true, force: true });
    },
    testLimit(30_000),
  );
});

describe("round 1: unsaved text, grep cap, contract", () => {
  it(
    "an unsaved anchor is not stale while the disk differs; once it matches, a move is reported",
    async () => {
      reset();
      const hint = {
        file: join(repo, "game.cpp"),
        startLine: 4,
        endLine: 5,
        documentVersion: 3,
        unsaved: true,
      };
      const a = (await anchorCode(
        "  int total = base + bonus;\n  return total * 3;",
        deps(),
        hint,
      )) as FileAnchor;
      const m: Mark = {
        label: "A",
        route: "ide",
        source: "VS Code",
        text: "x",
        takenAt: 0,
        windowRect: null,
        textRect: null,
        anchor: a,
        stale: null,
      };
      expect(await recheck(m, deps())).toEqual({ stale: null });
      const saved = [...SOURCE];
      saved[4] = "  return total * 3;";
      writeFileSync(join(repo, "game.cpp"), `${saved.join("\n")}\n`);
      // the input is frozen: recheck must not touch it, and hands back the new anchor
      Object.freeze(a);
      Object.freeze(m);
      const r = await recheck(m, deps());
      expect(r).toEqual({ stale: null, anchor: { ...a, unsaved: false } });
      expect(a.unsaved).toBe(true);
      const m2: Mark = { ...m, anchor: r.anchor ?? null };
      writeFileSync(join(repo, "game.cpp"), `// a\n// b\n// c\n${saved.join("\n")}\n`);
      expect(await recheck(m2, deps())).toEqual({ stale: { moved: { from: 4, to: 7 } } });
      reset();
    },
    testLimit(30_000),
  );

  it(
    "a grep that fills the cap is ambiguous; a one-hit window before line 1 is rejected",
    async () => {
      const full = Array.from({ length: 200 }, (_, i) => ({ file: "game.cpp", line: i + 1 }));
      const capped = deps({
        git: { ...deps().git, grep: async () => full },
      });
      expect(await anchorCode("  registry.add(handleOverlapEvent);", capped)).toBeNull();
      const early = deps({
        git: { ...deps().git, grep: async () => [{ file: "game.cpp", line: 1 }] },
      });
      expect(await anchorCode("short\n  registry.add(handleOverlapEvent);", early)).toBeNull();
    },
    testLimit(30_000),
  );

  it("failing deps never throw", async () => {
    const boom = (): never => {
      throw new Error("boom");
    };
    const bad = deps({ repos: async () => boom(), unrealProject: boom });
    expect(await anchorCode("  registry.add(handleOverlapEvent);", bad)).toBeNull();
    expect(await anchorLog("[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: x", bad)).toBeNull();
    const m: Mark = {
      label: "A",
      route: "clipboard",
      source: "t",
      text: "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: x",
      takenAt: 0,
      windowRect: null,
      textRect: null,
      anchor: {
        kind: "log",
        path: join(root, "none.log"),
        shownName: "none.log",
        line: 1,
        lineHash: "x",
        occurrences: 1,
        loggedAtMs: null,
        loggedAt: "2026.12.15-16.04.33:123",
        frame: 42,
        category: "LogShooter",
        verbosity: "Warning",
      },
      stale: null,
    };
    expect(await recheck(m, bad)).toEqual({ stale: null });
  });
});

describe("round 1: following a rotated log", () => {
  const OLD = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Overlap handler missing";
  const NEW = "[2026.12.15-17.30.00:001][ 7]LogShooter: Warning: Overlap handler missing";
  const FILL = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";

  async function markFor(): Promise<Mark> {
    writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${OLD}\n${OLD}\n`);
    const anchor = (await anchorLog(OLD, deps())) as LogAnchor;
    return {
      label: "A",
      route: "clipboard",
      source: "Unreal log",
      text: OLD,
      takenAt: 0,
      windowRect: null,
      textRect: null,
      anchor,
      stale: null,
    };
  }

  it(
    "counts occurrences; a recurring warning with another time is not followed",
    async () => {
      const m = await markFor();
      expect((m.anchor as LogAnchor).occurrences).toBe(2);
      const backup = join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");
      writeFileSync(backup, `${FILL}\n${OLD}\n${OLD}\n`);
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${NEW}\n`);
      const r = await recheck(m, deps());
      expect(r.stale).toBeNull();
      expect(r.followed).toMatchObject({ path: backup, line: 3, occurrences: 2 });
      rmSync(backup);
      expect(await recheck(m, deps())).toEqual({ stale: { gone: true } });
    },
    testLimit(30_000),
  );
});

describe("a warning that repeats across runs (R74)", () => {
  const OLDER = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Ammo pool exhausted";
  const NEWER = "[2026.12.15-17.30.00:001][  7]LogShooter: Warning: Ammo pool exhausted";
  const NEWEST = "[2026.12.15-17.31.12:450][ 96]LogShooter: Warning: Ammo pool exhausted";
  const FILL = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";
  const backup = (): string => join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");

  function setUp(): void {
    // The older run (16:04) went to a backup when the editor restarted; the newer run repeats it.
    writeFileSync(backup(), `${FILL}\n${FILL}\n${OLDER}\n`);
    writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${NEWER}\n${NEWEST}\n`);
  }

  it(
    "a stamped selection from an older run anchors to that run's line, not the newest",
    async () => {
      setUp();
      const a = (await anchorLog(OLDER, deps())) as LogAnchor;
      expect(a).toMatchObject({ path: backup(), line: 3, occurrences: 1, frame: 42 });
      expect(a.lineHash).toBe(linesHash([OLDER]));
      // Whitespace aside (a terminal's tabs and padding), the line as written is the line.
      const padded = (await anchorLog(
        `  ${OLDER.replace(": Ammo", ":   Ammo")}   `,
        deps(),
      )) as LogAnchor;
      expect(padded).toMatchObject({ path: backup(), line: 3 });
      rmSync(backup());
    },
    testLimit(30_000),
  );

  it(
    "a stamped selection whose own line is in no log is not anchored to another run's",
    async () => {
      setUp();
      rmSync(backup());
      expect(await anchorLog(OLDER, deps())).toBeNull();
    },
    testLimit(30_000),
  );

  it(
    "an unstamped Output Log copy still takes the newest and reports how often it appears",
    async () => {
      setUp();
      const a = (await anchorLog("LogShooter: Warning: Ammo pool exhausted", deps())) as LogAnchor;
      expect(a).toMatchObject({
        path: join(logsDir, "Shooter.log"),
        line: 3,
        occurrences: 3,
        frame: 96,
      });
      rmSync(backup());
    },
    testLimit(30_000),
  );
});

describe("round 2: header-less non-diff text", () => {
  const lines = (r: string[]): string => `${r.join("\n")}\n`;
  const add = async (name: string, body: string[]): Promise<void> => {
    writeFileSync(join(repo, name), lines(body));
    git(repo, "add", name);
  };
  const drop = (name: string): void => git(repo, "rm", "-q", "-f", name);

  it(
    "a YAML steps list, a Markdown bullet and `--` comment SQL anchor to all their lines",
    async () => {
      await add("ci.yaml", [
        "name: build",
        "steps:",
        "- name: checkout",
        "  uses: actions/checkout",
        "- name: compile the game",
        "  run: make all",
        "done: true",
      ]);
      const yaml = await anchorCode(
        "- name: checkout\n  uses: actions/checkout\n- name: compile the game\n  run: make all",
        deps(),
      );
      expect(yaml).toMatchObject({ shownPath: "ci.yaml", startLine: 3, endLine: 6 });
      await add("notes.md", [
        "# Notes",
        "",
        "- first thing to remember",
        "  continued on the next line",
        "  and one more continuation",
        "",
      ]);
      const md = await anchorCode(
        "- first thing to remember\n  continued on the next line\n  and one more continuation",
        deps(),
      );
      expect(md).toMatchObject({ shownPath: "notes.md", startLine: 3, endLine: 5 });
      await add("q.sql", [
        "BEGIN;",
        "-- load every active customer",
        "  SELECT id, name FROM customers",
        "  WHERE active = 1;",
        "COMMIT;",
      ]);
      const sql = await anchorCode(
        "-- load every active customer\n  SELECT id, name FROM customers\n  WHERE active = 1;",
        deps(),
      );
      expect(sql).toMatchObject({ shownPath: "q.sql", startLine: 2, endLine: 4 });
      drop("ci.yaml");
      drop("notes.md");
      drop("q.sql");
    },
    testLimit(60_000),
  );
});

describe("round 2: log follow, time base and hint confinement", () => {
  // CI runs in UTC, where local and UTC readings coincide; a zone with an offset tells them apart.
  const savedTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "Asia/Kolkata";
  });
  afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  const WARN = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Overlap handler missing";
  const OTHER = "[2026.12.15-17.30.00:001][  7]LogShooter: Warning: Overlap handler missing";
  const FILL = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";
  const PANEL = "LogShooter: Warning: Overlap handler missing";

  function markOf(text: string, anchor: LogAnchor | null): Mark {
    return {
      label: "A",
      route: "clipboard",
      source: "Unreal log",
      text,
      takenAt: 0,
      windowRect: null,
      textRect: null,
      anchor,
      stale: null,
    };
  }

  async function rotate(): Promise<string> {
    const backup = join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");
    writeFileSync(backup, readFileSync(join(logsDir, "Shooter.log")));
    writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${OTHER}\n`);
    return backup;
  }

  it(
    "a panel copy and a redacted mark are still followed into the backup by the line's hash",
    async () => {
      for (const text of [PANEL, "[redacted]"]) {
        writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
        const a = (await anchorLog(PANEL, deps())) as LogAnchor;
        expect(a.line).toBe(2);
        const backup = await rotate();
        const r = await recheck(markOf(text, a), deps());
        expect(r.stale).toBeNull();
        expect(r.followed).toMatchObject({ path: backup, line: 2 });
        expect(r.anchor).toEqual(r.followed);
        // the recurring warning at another time is a different line: not followed
        rmSync(backup);
        expect(await recheck(markOf(text, a), deps())).toEqual({ stale: { gone: true } });
      }
    },
    testLimit(30_000),
  );

  it(
    "loggedAtMs: a UTC file, a local-time file and the IDE hint path",
    async () => {
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      const utc = (await anchorLog(PANEL, deps())) as LogAnchor;
      expect(utc.loggedAtMs).toBe(Date.UTC(2026, 11, 15, 16, 4, 33, 123));
      const hint = await anchorLog(WARN, deps(), { file: join(logsDir, "Shooter.log"), line: 2 });
      expect(hint?.loggedAtMs).toBe(utc.loggedAtMs);
      writeFileSync(
        join(logsDir, "Shooter.log"),
        `Log file open, 12/15/26 16:04:30\n${FILL}\n${WARN}\n`,
      );
      const local = (await anchorLog(PANEL, deps())) as LogAnchor;
      expect(local.loggedAtMs).toBe(new Date(2026, 11, 15, 16, 4, 33, 123).getTime());
      expect(local.loggedAtMs).not.toBe(Date.UTC(2026, 11, 15, 16, 4, 33, 123));
      const hintLocal = await anchorLog(WARN, deps(), {
        file: join(logsDir, "Shooter.log"),
        line: 3,
      });
      expect(hintLocal?.loggedAtMs).toBe(local.loggedAtMs);
      // a followed anchor keeps the file's own base too
      const backup = join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");
      writeFileSync(backup, readFileSync(join(logsDir, "Shooter.log")));
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n`);
      const r = await recheck(markOf(PANEL, local), deps());
      expect(r.followed?.loggedAtMs).toBe(local.loggedAtMs);
      rmSync(backup);
    },
    testLimit(30_000),
  );

  it(
    "a hint outside Saved/Logs, or a FIFO, is not used and nothing hangs",
    async () => {
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      const elsewhere = join(root, "elsewhere.txt");
      writeFileSync(elsewhere, `${FILL}\n${WARN}\n`);
      const escape = join(logsDir, "..", "..", "elsewhere.txt");
      // R53: the hint's own folder cannot be told, so the active project's same line is not taken.
      expect(await anchorLog(PANEL, deps(), { file: escape, line: 2 })).toBeNull();
      expect(
        await anchorLog("not a log line at all", deps(), { file: escape, line: 2 }),
      ).toBeNull();
      const active = (await anchorLog(PANEL, deps())) as LogAnchor;
      expect(active.path).toBe(join(logsDir, "Shooter.log"));
      if (process.platform !== "win32") {
        const fifo = join(logsDir, "pipe.log");
        execFileSync("mkfifo", [fifo]);
        try {
          expect(await anchorLog(PANEL, deps(), { file: fifo, line: 1 })).toBeNull();
          const stale = markOf(PANEL, {
            ...active,
            path: fifo,
            line: 1,
          });
          expect((await recheck(stale, deps())).stale).toBeNull();
        } finally {
          rmSync(fifo);
        }
      }
    },
    testLimit(30_000),
  );
});

describe("round 3: header-less selections", () => {
  const add = (name: string, body: string[]): void => {
    writeFileSync(join(repo, name), `${body.join("\n")}\n`);
    git(repo, "add", name);
  };
  const drop = (name: string): void => git(repo, "rm", "-q", "-f", name);
  const commit = (msg: string): void =>
    git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", msg);

  it(
    "a cut-off last line of YAML or `--` comments is plain text, side new",
    async () => {
      add("ci.yaml", [
        "name: build",
        "- name: checkout the sources",
        "- name: compile the whole game",
        "done: true",
      ]);
      add("q.sql", [
        "BEGIN;",
        "-- load every active customer",
        "-- and their open orders",
        "COMMIT;",
      ]);
      // In HEAD too, so a removed-side reading of the `-` lines could also find them there.
      commit("nb2");
      try {
        const yaml = await anchorCode(
          "- name: checkout the sources\n- name: compile the wh",
          deps(),
        );
        expect(yaml).toMatchObject({ shownPath: "ci.yaml", startLine: 2, endLine: 3, side: "new" });
        const sql = await anchorCode(
          "-- load every active customer\n-- and their open ord",
          deps(),
        );
        expect(sql).toMatchObject({ shownPath: "q.sql", startLine: 2, endLine: 3, side: "new" });
      } finally {
        drop("ci.yaml");
        drop("q.sql");
        commit("drop nb2");
      }
    },
    testLimit(60_000),
  );

  it(
    "a header-less diff takes its new side from the working tree, not the removed lines",
    async () => {
      reset();
      // The context line is the longest, with removed lines before it: a raw-line grep keys on it
      // at raw index 2, so its one hit (line 4) puts a five-line window at line 2. The new side,
      // with the removed lines left out, is lines 4-6.
      const text = [
        "-  int old = 1;",
        "-  int older = 2;",
        "   int total = base + bonus;",
        "+  return total * 2;",
        " }",
      ].join("\n");
      const a = await anchorCode(text, deps());
      expect(a).toMatchObject({ startLine: 4, endLine: 6, side: "new" });
      expect(a?.linesHash).toBe(linesHash(SOURCE.slice(3, 6)));
    },
    testLimit(60_000),
  );

  it(
    "a header-less diff whose new side is cut off matches no reading and stays unanchored",
    async () => {
      reset();
      // No reading of R49 fits: the plain lines carry markers, the new side's last line is cut off
      // (step 2 needs whole lines), and the old side is not in HEAD. A loose raw-line grep would
      // take the context line's one hit and give game.cpp:2-5.
      const text = [
        "-  int old = 1;",
        "-  int older = 2;",
        "   int total = base + bonus;",
        "+  return tot",
      ].join("\n");
      expect(await anchorCode(text, deps())).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "a header-less removed-only diff is anchored in HEAD by its whole old side, or not at all",
    async () => {
      writeFileSync(
        join(repo, "old.cpp"),
        "first kept line();\nlegacy cleanup routine call();\nlegacy second step();\nlast();\n",
      );
      git(repo, "add", "old.cpp");
      git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "old");
      writeFileSync(join(repo, "old.cpp"), "first kept line();\nlast();\n");
      const a = await anchorCode("-legacy cleanup routine call();\n-legacy second step();", deps());
      expect(a).toMatchObject({ side: "removed", shownPath: "old.cpp", startLine: 2, endLine: 3 });
      const no = await anchorCode("-legacy cleanup routine call();\n-legacy third step();", deps());
      expect(no).toBeNull();
      git(repo, "rm", "-q", "-f", "old.cpp");
      git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "drop old");
    },
    testLimit(60_000),
  );
});

describe("round 3: a log's own folder, FIFOs and indented lines", () => {
  const WARN = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Overlap handler missing";
  const FILL = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";
  const mark = (anchor: LogAnchor | null): Mark => ({
    label: "A",
    route: "clipboard",
    source: "Unreal log",
    text: "x",
    takenAt: 0,
    windowRect: null,
    textRect: null,
    anchor,
    stale: null,
  });

  it(
    "an intact line is not gone when the active project is null or another project",
    async () => {
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      const a = (await anchorLog(WARN, deps())) as LogAnchor;
      const other = join(root, "Other");
      mkdirSync(join(other, "Saved", "Logs"), { recursive: true });
      const elsewhere = deps({
        unrealProject: () => ({
          projectName: "Other",
          projectDir: other,
          logsDir: join(other, "Saved", "Logs"),
        }),
      });
      expect(await recheck(mark(a), deps({ unrealProject: () => null }))).toEqual({ stale: null });
      expect(await recheck(mark(a), elsewhere)).toEqual({ stale: null });
    },
    testLimit(30_000),
  );

  it(
    "a hint into a non-active project's Saved/Logs anchors; two .uproject files give null",
    async () => {
      const proj = join(root, "Second");
      const logs = join(proj, "Saved", "Logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(proj, "Second.uproject"), "{}\n");
      const file = join(logs, "Second.log");
      writeFileSync(file, `${FILL}\n${WARN}\n`);
      expect(await anchorLog(WARN, deps(), { file, line: 2 })).toMatchObject({
        line: 2,
        path: file,
      });
      writeFileSync(join(proj, "Third.uproject"), "{}\n");
      // R53: the active project's Shooter.log has the same line, and it is not taken instead.
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      expect(await anchorLog(WARN, deps(), { file, line: 2 })).toBeNull();
    },
    testLimit(30_000),
  );

  it.skipIf(process.platform === "win32")(
    "a FIFO named like the current log does not hang the follow",
    async () => {
      const old = join(logsDir, "Shooter-backup-2026.12.15-16.00.00.log");
      const newer = join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");
      writeFileSync(old, `${FILL}\n${WARN}\n`);
      const a = (await anchorLog(WARN, deps(), { file: old, line: 2 })) as LogAnchor;
      writeFileSync(newer, `${FILL}\n${WARN}\n`);
      writeFileSync(old, `${FILL}\n`);
      rmSync(join(logsDir, "Shooter.log"), { force: true });
      execFileSync("mkfifo", [join(logsDir, "Shooter.log")]);
      try {
        const r = await recheck(mark(a), deps());
        expect(r.followed).toMatchObject({ path: newer, line: 2 });
      } finally {
        rmSync(join(logsDir, "Shooter.log"));
        rmSync(old);
        rmSync(newer);
      }
    },
    testLimit(30_000),
  );

  it(
    "an indented continuation line hinted from the IDE is followed after rotation",
    async () => {
      const cont = "   LogShooter: Warning: indented detail of the overlap";
      const file = join(logsDir, "Shooter.log");
      writeFileSync(file, `${FILL}\n${cont}\n`);
      const a = (await anchorLog(cont, deps(), { file, line: 2 })) as LogAnchor;
      expect(a.category).toBe("LogShooter");
      const backup = join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");
      writeFileSync(backup, readFileSync(file));
      writeFileSync(file, `${FILL}\n`);
      const r = await recheck(mark(a), deps());
      expect(r.followed).toMatchObject({ path: backup, line: 2 });
      rmSync(backup);
    },
    testLimit(30_000),
  );
});

/** A line as Konsole shows it: a tab is spaces to the next 8th column; trailing blanks are lost. */
function shown(line: string): string {
  let out = "";
  for (const ch of line) out += ch === "\t" ? " ".repeat(8 - (out.length % 8)) : ch;
  return out.trimEnd();
}

describe("round 4: tabs a terminal shows as spaces (R52)", () => {
  const commit = (msg: string): void =>
    git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", msg);
  // Unreal C++ is indented with tabs, and line 5 ends in one.
  const HEAD_TABS = [
    "void AShooterCharacter::Fire()",
    "{",
    "\tif (CurrentWeapon != nullptr)",
    "\t{",
    "\t\tCurrentWeapon->StartFire();\t",
    "\t\tCurrentWeapon->PlayFireSound();",
    "\t}",
    "}",
  ];
  const TREE_TABS = [
    "void AShooterCharacter::Fire()",
    "{",
    "\tif (CurrentWeapon != nullptr)",
    "\t{",
    "\t\tCurrentWeapon->StartFire(this);\t",
    "\t}",
    "}",
  ];
  const markOf = (anchor: FileAnchor | null): Mark => ({
    label: "A",
    route: "clipboard",
    source: "Konsole",
    text: "x",
    takenAt: 0,
    windowRect: null,
    textRect: null,
    anchor,
    stale: null,
  });

  beforeAll(() => {
    writeFileSync(join(repo, "tabs.cpp"), `${HEAD_TABS.join("\n")}\n`);
    git(repo, "add", "tabs.cpp");
    commit("tabs");
    writeFileSync(join(repo, "tabs.cpp"), `${TREE_TABS.join("\n")}\n`);
  });
  afterAll(() => {
    git(repo, "rm", "-q", "-f", "tabs.cpp");
    commit("drop tabs");
  });

  it(
    "tab-indented code copied with spaces anchors as plain text (step 1), hashed as the file has it",
    async () => {
      const whole = TREE_TABS.slice(2, 6).map(shown);
      // A cut-off first line carries no diff marker, so only the plain reading can take it.
      const cut = ["(CurrentWeapon != nullptr)", ...whole.slice(1)];
      for (const sel of [whole, cut]) {
        const a = await anchorCode(sel.join("\n"), deps());
        expect(a).toMatchObject({ shownPath: "tabs.cpp", startLine: 3, endLine: 6, side: "new" });
        expect(a?.linesHash).toBe(linesHash(TREE_TABS.slice(2, 6)));
        expect(a?.linesHash).not.toBe(linesHash(sel));
        // the stored hash is the file's, so the file still matches it exactly
        expect(await recheck(markOf(a), deps())).toEqual({ stale: null });
      }
    },
    testLimit(60_000),
  );

  it(
    "a header-less diff copied from a terminal anchors its new side in the working tree (step 2)",
    async () => {
      const sel = [
        ` ${TREE_TABS[3]}`,
        `-${HEAD_TABS[4]}`,
        `-${HEAD_TABS[5]}`,
        `+${TREE_TABS[4]}`,
        ` ${TREE_TABS[5]}`,
      ].map(shown);
      const a = await anchorCode(sel.join("\n"), deps());
      expect(a).toMatchObject({ shownPath: "tabs.cpp", startLine: 4, endLine: 6, side: "new" });
      expect(a?.linesHash).toBe(linesHash(TREE_TABS.slice(3, 6)));
    },
    testLimit(60_000),
  );

  it(
    "a removed-only diff copied from a terminal anchors its old side in HEAD (step 3), hashed as HEAD has it",
    async () => {
      const sel = [`-${HEAD_TABS[4]}`, `-${HEAD_TABS[5]}`].map(shown);
      const a = await anchorCode(sel.join("\n"), deps());
      expect(a).toMatchObject({
        shownPath: "tabs.cpp",
        startLine: 5,
        endLine: 6,
        side: "removed",
      });
      expect(a?.linesHash).toBe(linesHash(HEAD_TABS.slice(4, 6)));
      expect(a?.linesHash).not.toBe(linesHash(sel.map((l) => l.slice(1))));
    },
    testLimit(60_000),
  );
});

describe("round 4: deleted logs, hints with no project, odd .uproject entries", () => {
  const WARN = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Overlap handler missing";
  const PACKAGED = "[2026.12.15-09.00.00:000][  5]LogShooter: Warning: Overlap handler missing";
  const FILL = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";
  const older = (): string => join(logsDir, "Shooter-backup-2026.12.15-16.00.00.log");
  const newer = (): string => join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");
  const mark = (anchor: LogAnchor | null): Mark => ({
    label: "A",
    route: "ide",
    source: "Rider",
    text: "x",
    takenAt: 0,
    windowRect: null,
    textRect: null,
    anchor,
    stale: null,
  });
  /** `<root>/<name>/Saved/Logs`, with `<name>.uproject` unless told otherwise. */
  const project = (name: string, uproject = true): string => {
    const logs = join(root, name, "Saved", "Logs");
    mkdirSync(logs, { recursive: true });
    if (uproject) writeFileSync(join(root, name, `${name}.uproject`), "{}\n");
    return logs;
  };
  const cleanup = (): void => {
    rmSync(older(), { force: true });
    rmSync(newer(), { force: true });
  };

  it(
    "a deleted backup whose line is nowhere else is gone",
    async () => {
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n`);
      writeFileSync(older(), `${FILL}\n${WARN}\n`);
      try {
        const a = (await anchorLog(WARN, deps(), { file: older(), line: 2 })) as LogAnchor;
        expect(a.path).toBe(older());
        rmSync(older());
        expect(await recheck(mark(a), deps())).toEqual({ stale: { gone: true } });
      } finally {
        cleanup();
      }
    },
    testLimit(30_000),
  );

  it(
    "a deleted backup whose line survives in another backup is followed there",
    async () => {
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n`);
      writeFileSync(older(), `${FILL}\n${WARN}\n`);
      try {
        const a = (await anchorLog(WARN, deps(), { file: older(), line: 2 })) as LogAnchor;
        writeFileSync(newer(), `${FILL}\n${FILL}\n${WARN}\n`);
        rmSync(older());
        const r = await recheck(mark(a), deps());
        expect(r.stale).toBeNull();
        expect(r.followed).toMatchObject({ path: newer(), line: 3 });
        expect(r.anchor).toEqual(r.followed);
      } finally {
        cleanup();
      }
    },
    testLimit(30_000),
  );

  it(
    "a log whose whole Saved/Logs is gone is not stale, and is not looked for in the active project",
    async () => {
      const logs = project("Wiped");
      const file = join(logs, "Wiped.log");
      writeFileSync(file, `${FILL}\n${WARN}\n`);
      const a = (await anchorLog(WARN, deps(), { file, line: 2 })) as LogAnchor;
      expect(a.path).toBe(file);
      // the active project has the very same line
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      rmSync(join(root, "Wiped", "Saved"), { recursive: true, force: true });
      expect(await recheck(mark(a), deps())).toEqual({ stale: null });
    },
    testLimit(30_000),
  );

  it(
    "a packaged game's log (no .uproject) gives null, not the editor's line with that message (R53)",
    async () => {
      const logs = project(join("Packaged", "Shooter"), false);
      const file = join(logs, "Shooter.log");
      writeFileSync(file, `${FILL}\n${PACKAGED}\n`);
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      expect(await anchorLog(PACKAGED, deps(), { file, line: 2 })).toBeNull();
    },
    testLimit(30_000),
  );

  it(
    "a hinted line that cannot be read is looked for in the hint's own project, never the active one",
    async () => {
      const logs = project("Own");
      writeFileSync(join(logs, "Own.log"), `${FILL}\n`);
      const backup = join(logs, "Own-backup-2026.12.15-17.00.00.log");
      writeFileSync(backup, `${FILL}\n${WARN}\n`);
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      // past the end of the file, and a file that is no longer there
      for (const hint of [
        { file: join(logs, "Own.log"), line: 5 },
        { file: join(logs, "Purged.log"), line: 2 },
      ]) {
        expect(await anchorLog(WARN, deps(), hint)).toMatchObject({ path: backup, line: 2 });
      }
    },
    testLimit(30_000),
  );

  it.skipIf(process.platform === "win32")(
    "a dangling .uproject link is skipped, and off Windows a .UPROJECT name is not a project file",
    async () => {
      const logs = project("Dangle");
      symlinkSync(join(root, "Dangle", "nowhere"), join(root, "Dangle", "Broken.uproject"));
      const file = join(logs, "Dangle.log");
      writeFileSync(file, `${FILL}\n${WARN}\n`);
      writeFileSync(join(logsDir, "Shooter.log"), `${FILL}\n${WARN}\n`);
      expect(await anchorLog(WARN, deps(), { file, line: 2 })).toMatchObject({
        path: file,
        line: 2,
      });
      writeFileSync(join(root, "Dangle", "Upper.UPROJECT"), "{}\n");
      expect(await anchorLog(WARN, deps(), { file, line: 2 })).toMatchObject({
        path: file,
        line: 2,
      });
    },
    testLimit(30_000),
  );
});

describe("round 5: one block at two indent depths", () => {
  const commit = (msg: string): void =>
    git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", msg);
  // Lines 3-6 and 9-12 differ only in their tabs.
  const DUP = [
    "void AShooterCharacter::Reload()",
    "{",
    "\tif (CurrentWeapon != nullptr)",
    "\t{",
    "\t\tCurrentWeapon->StartReload(this);",
    "\t}",
    "\tfor (AWeapon* Spare : SpareWeapons)",
    "\t{",
    "\t\tif (CurrentWeapon != nullptr)",
    "\t\t{",
    "\t\t\tCurrentWeapon->StartReload(this);",
    "\t\t}",
    "\t}",
    "}",
  ];
  const write = (lines: string[]): void =>
    writeFileSync(join(repo, "dup.cpp"), `${lines.join("\n")}\n`);
  const block = DUP.slice(2, 6);

  beforeAll(() => {
    write(DUP);
    git(repo, "add", "dup.cpp");
    commit("dup");
  });
  afterAll(() => {
    git(repo, "rm", "-q", "-f", "dup.cpp");
    commit("drop dup");
  });

  it(
    "copied with its own tabs it anchors where it is written; shown as spaces, or written twice, null",
    async () => {
      const a = await anchorCode(block.join("\n"), deps());
      expect(a).toMatchObject({ shownPath: "dup.cpp", startLine: 3, endLine: 6, side: "new" });
      expect(a?.linesHash).toBe(linesHash(block));
      // a terminal copy fits both depths equally
      expect(await anchorCode(block.map(shown).join("\n"), deps())).toBeNull();
      // the same block written twice at the same depth: two exact windows
      write([...DUP, "void Again()", "{", ...block, "}"]);
      try {
        expect(await anchorCode(block.join("\n"), deps())).toBeNull();
      } finally {
        write(DUP);
      }
    },
    testLimit(60_000),
  );

  it(
    "a removed-only copy with its own tabs anchors in HEAD where it is written; shown as spaces, null",
    async () => {
      write([...DUP.slice(0, 2), ...DUP.slice(6)]);
      try {
        const removed = block.map((l) => `-${l}`);
        const a = await anchorCode(removed.join("\n"), deps());
        expect(a).toMatchObject({
          shownPath: "dup.cpp",
          startLine: 3,
          endLine: 6,
          side: "removed",
        });
        expect(a?.linesHash).toBe(linesHash(block));
        expect(await anchorCode(removed.map(shown).join("\n"), deps())).toBeNull();
      } finally {
        write(DUP);
      }
    },
    testLimit(60_000),
  );
});

describe("a place he excluded is never read for a mark (M3)", () => {
  const commit = (msg: string): void =>
    git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", msg);
  const TUNING = [
    "void secretTuning(Config& config) {",
    "  config.apply(tuningTableForBosses);",
    "}",
  ];
  const ONLY_PRIVATE = "  config.apply(onlyInThePrivateFolder);";
  const OLDER = "[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Ammo pool exhausted";
  const NEWER = "[2026.12.15-17.30.00:001][  7]LogShooter: Warning: Ammo pool exhausted";
  const FILL = "[2026.12.15-16.04.30:001][  1]LogInit: Display: Booting";
  const backup = (): string => join(logsDir, "Shooter-backup-2026.12.15-17.00.00.log");
  const current = (): string => join(logsDir, "Shooter.log");
  const under = (dir: string) => (p: string) =>
    [join(repo, dir), join(realRepo, dir)].some((d) => p === d || p.startsWith(`${d}${sep}`));

  beforeAll(() => {
    mkdirSync(join(repo, "private"), { recursive: true });
    mkdirSync(join(repo, "open"), { recursive: true });
    writeFileSync(join(repo, "private", "tuning.cpp"), `${TUNING.join("\n")}\n`);
    writeFileSync(join(repo, "open", "tuning.cpp"), `${TUNING.join("\n")}\n`);
    writeFileSync(join(repo, "private", "only.cpp"), `// one\n${ONLY_PRIVATE}\n`);
    git(repo, "add", "private", "open");
    commit("tuning twice");
  });
  afterAll(() => {
    git(repo, "rm", "-q", "-r", "-f", "private", "open");
    commit("drop tuning");
    rmSync(backup(), { force: true });
  });

  /** The deps with `excluded` set, recording every file read through them. */
  function watched(excluded?: (p: string) => boolean): { d: AnchorDeps; read: string[] } {
    const read: string[] = [];
    const d = deps({
      ...(excluded ? { excluded } : {}),
      readFile: async (f) => {
        read.push(f);
        return readFileCapped(f);
      },
      readLogLine: async (f, n) => {
        read.push(f);
        return readLogLine(f, n);
      },
      git: {
        ...deps().git,
        showHead: async (r, f) => {
          read.push(join(r, f));
          return gitShowHead(r, f);
        },
      },
    });
    return { d, read };
  }

  it(
    "code in an excluded folder and in an open one anchors to the open one; the excluded copy is never read",
    async () => {
      // Both copies count without the exclusion, so the place cannot be told.
      expect(await anchorCode(TUNING.join("\n"), watched().d)).toBeNull();
      const { d, read } = watched(under("private"));
      const a = await anchorCode(TUNING.join("\n"), d);
      expect(a).toMatchObject({ shownPath: "open/tuning.cpp", startLine: 1, endLine: 3 });
      expect(read.filter(under("private"))).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "a removed line whose only copy in HEAD is in an excluded folder is not anchored, and HEAD's copy is not read",
    async () => {
      const headed = [
        "--- a/private/only.cpp",
        "+++ b/private/only.cpp",
        "@@ -2,1 +2,0 @@",
        `-${ONLY_PRIVATE}`,
      ].join("\n");
      const open = watched();
      expect(await anchorCode(`-${ONLY_PRIVATE}`, open.d)).toMatchObject({
        side: "removed",
        shownPath: "private/only.cpp",
      });
      expect(await anchorCode(headed, open.d)).toMatchObject({ side: "removed" });
      const { d, read } = watched(under("private"));
      expect(await anchorCode(`-${ONLY_PRIVATE}`, d)).toBeNull();
      expect(await anchorCode(headed, d)).toBeNull();
      expect(read).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "an excluded Saved/Logs is not searched: no anchor from it, with or without a hint, and no line read",
    async () => {
      writeFileSync(current(), `${FILL}\n${OLDER}\n`);
      expect(await anchorLog(OLDER, watched().d)).toMatchObject({ path: current(), line: 2 });
      const { d, read } = watched((p) => p === logsDir || p.startsWith(`${logsDir}${sep}`));
      expect(await anchorLog(OLDER, d)).toBeNull();
      expect(await anchorLog(OLDER, d, { file: current(), line: 2 })).toBeNull();
      expect(await anchorLog("LogShooter: Warning: Ammo pool exhausted", d)).toBeNull();
      expect(read).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "an excluded backup is not searched: a line only there is not anchored, and the count leaves it out",
    async () => {
      writeFileSync(backup(), `${FILL}\n${FILL}\n${OLDER}\n`);
      writeFileSync(current(), `${FILL}\n${NEWER}\n`);
      const open = watched();
      expect(await anchorLog(OLDER, open.d)).toMatchObject({ path: backup(), line: 3 });
      const panelCopy = "LogShooter: Warning: Ammo pool exhausted";
      expect(await anchorLog(panelCopy, open.d)).toMatchObject({ occurrences: 2 });
      const { d, read } = watched((p) => p === backup());
      expect(await anchorLog(OLDER, d)).toBeNull();
      expect(await anchorLog(OLDER, d, { file: backup(), line: 3 })).toBeNull();
      expect(await anchorLog(panelCopy, d)).toMatchObject({
        path: current(),
        line: 2,
        occurrences: 1,
      });
      expect(read.filter((f) => f === backup())).toEqual([]);
      rmSync(backup());
    },
    testLimit(30_000),
  );

  it(
    "a rotated line is not followed into an excluded backup",
    async () => {
      writeFileSync(current(), `${FILL}\n${OLDER}\n`);
      const anchor = (await anchorLog(OLDER, watched().d)) as LogAnchor;
      const mark: Mark = {
        label: "A",
        route: "clipboard",
        source: "Unreal log",
        text: OLDER,
        takenAt: 0,
        windowRect: null,
        textRect: null,
        anchor,
        stale: null,
      };
      writeFileSync(backup(), readFileSync(current()));
      writeFileSync(current(), `${FILL}\n`);
      expect((await recheck(mark, watched().d)).followed).toMatchObject({ path: backup() });
      const { d, read } = watched((p) => p === backup());
      expect(await recheck(mark, d)).toEqual({ stale: { gone: true } });
      expect(read.filter((f) => f === backup())).toEqual([]);
      rmSync(backup());
    },
    testLimit(30_000),
  );
});
