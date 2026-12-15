import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readLogLine } from "../src/core/theseTwo/unrealLogLine";
import { readGitBranch } from "../src/core/gitBranch";
import { gitFileUncommitted, gitGrepFixed, gitHead, gitRepoRoot } from "../src/core/gitReadOnly";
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
    },
    ...over,
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "anchor-"));
  repo = join(root, "repo");
  logsDir = join(root, "Saved", "Logs");
  mkdirSync(repo);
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
      expect(a?.path).toBe(join(repo, "game.cpp"));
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

  it("no Unreal project and no hint gives null; a hint anchors directly", async () => {
    const file = join(root, "ide.log");
    writeFileSync(file, `${FILLER}\n${WARN}\n`);
    expect(await anchorLog(WARN, deps({ unrealProject: () => null }))).toBeNull();
    const a = await anchorLog(WARN, deps({ unrealProject: () => null }), { file, line: 2 });
    expect(a).toMatchObject({ line: 2, path: file, category: "LogShooter" });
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
