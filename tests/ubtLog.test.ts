import * as fs from "node:fs";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  projectPathsInUbtLogs,
  readUbtLogFile,
  readUbtRun,
  sameProjectPath,
  ubtLogCandidates,
} from "../src/core/ubtLog.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "ubt");
const fixture = (name: string): Promise<string> => readFile(join(FIXTURES, name), "utf8");

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ubtlog-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("ubtLog", () => {
  it("reads a successful Linux run", async () => {
    const run = readUbtRun(await fixture("success-linux.txt"));
    expect(run.parse.status).toBe("green");
    expect(run.projectPath).toBe("/home/user/Documents/Unreal Projects/Orbit/Orbit.uproject");
    expect(run.target).toBe("OrbitEditor");
    expect(run.startedAt).toBe("2026-11-21T03:33:25Z");
    expect(run.runKey).toMatch(/^[0-9a-f]{12}$/);
  });

  it("reads a failed Windows run with a quoted path with spaces", async () => {
    const run = readUbtRun(await fixture("failure-windows.txt"));
    expect(run.parse.status).toBe("red");
    expect(run.parse.firstError?.line).toBe(12);
    expect(run.projectPath?.endsWith("Orbit\\Orbit.uproject")).toBe(true);
    expect(run.projectPath).toContain("Unreal Projects");
    expect(run.target).toBe("OrbitEditor");
  });

  it("reads a clang failure", async () => {
    const run = readUbtRun(await fixture("failure-clang.txt"));
    expect(run.parse.status).toBe("red");
    expect(run.parse.firstError?.file).toContain("Foo.cpp");
    expect(run.parse.firstError?.line).toBe(12);
  });

  // M9: a log saved with a byte-order mark still names its run.
  it("reads a log that starts with a UTF-8 byte-order mark", async () => {
    const text = await fixture("success-linux.txt");
    const plain = readUbtRun(text);
    const marked = readUbtRun(`\uFEFF${text}`);
    expect(marked.runKey).toBe(plain.runKey);
    expect(marked.startedAt).toBe("2026-11-21T03:33:25Z");

    const dir = await tempDir();
    const file = join(dir, "Log.txt");
    await writeFile(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]));
    expect((await readUbtLogFile(file))?.runKey).toBe(plain.runKey);
  });

  it("has no run key without a Log started line", () => {
    const run = readUbtRun("Result: Succeeded");
    expect(run.runKey).toBeNull();
    expect(run.startedAt).toBeNull();
  });

  it("falls back to the resolved project line and the command line's first argument", () => {
    const run = readUbtRun(
      [
        "Resolved project argument /p/My Game/My.uproject to /p/My Game/My.uproject",
        "Command line: /e/UnrealBuildTool.dll MyEditor Linux Development -Foo",
      ].join("\n"),
    );
    expect(run.projectPath).toBe("/p/My Game/My.uproject");
    expect(run.target).toBe("MyEditor");
  });

  it("reads an unquoted project argument", () => {
    const run = readUbtRun(
      "Command line: UnrealBuildTool.exe MyEditor Win64 -Project=C:\\g\\My.uproject -x",
    );
    expect(run.projectPath).toBe("C:\\g\\My.uproject");
    expect(run.target).toBe("MyEditor");
  });

  it("gives different run keys to different runs", async () => {
    const a = readUbtRun(await fixture("success-linux.txt"));
    const b = readUbtRun(await fixture("failure-clang.txt"));
    expect(a.runKey).not.toBe(b.runKey);
  });

  it("compares project paths the way the platform does", () => {
    expect(sameProjectPath("C:\\A\\Orbit.uproject", "c:/a/orbit.uproject", "win32")).toBe(true);
    expect(sameProjectPath("C:\\A\\Orbit.uproject", "c:/a/orbit.uproject", "linux")).toBe(false);
    expect(sameProjectPath("/a/b/../c/O.uproject", "/a/c/o.uproject", "darwin")).toBe(true);
    expect(sameProjectPath("/a/b/../c/O.uproject", "/a/c/o.uproject", "linux")).toBe(false);
    expect(sameProjectPath("/a/c/O.uproject", "/a/c/O.uproject", "linux")).toBe(true);
  });

  it("returns null for a missing log", async () => {
    const dir = await tempDir();
    expect(await readUbtLogFile(join(dir, "nope.txt"))).toBeNull();
  });

  it("reads a small file whole", async () => {
    const dir = await tempDir();
    const file = join(dir, "Log.txt");
    await writeFile(file, await fixture("success-linux.txt"));
    const run = await readUbtLogFile(file);
    expect(run?.parse.status).toBe("green");
    expect(run?.target).toBe("OrbitEditor");
  });

  it("reads only the head and tail of a large log", async () => {
    const dir = await tempDir();
    const file = join(dir, "Log.txt");
    const head = await fixture("failure-clang.txt");
    const headOnly = head.split("\n").slice(0, 3).join("\n");
    const filler = "Compiling x.cpp\n".repeat((6 * 1024 * 1024) / 16);
    await writeFile(file, `${headOnly}\n${filler}Result: Failed (OtherCompilationError)\n`);
    const size = (await stat(file)).size;
    const probe = await fs.promises.open(file, "r");
    const handleProto = Object.getPrototypeOf(probe) as {
      read: (...args: unknown[]) => Promise<unknown>;
    };
    await probe.close();
    const requested: number[] = [];
    const originalRead = handleProto.read;
    const readSpy = vi.spyOn(handleProto, "read").mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const length = args[2];
      requested.push(typeof length === "number" ? length : 0);
      return originalRead.apply(this, args);
    });
    const readFileSpy = vi.spyOn(fs.promises, "readFile");
    const run = await readUbtLogFile(file);
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(readSpy).toHaveBeenCalled();
    expect(size).toBeGreaterThan(6 * 1024 * 1024);
    expect(requested.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(
      64 * 1024 + 2 * 1024 * 1024,
    );
    expect(Math.max(...requested)).toBeLessThan(size);
    expect(run?.parse.status).toBe("red");
    expect(run?.projectPath).toBe("/home/user/Documents/Unreal Projects/Orbit/Orbit.uproject");
    expect(run?.startedAt).toBe("2026-11-21T03:50:10Z");
  });

  it("lists the projects a build log names", async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, "Log-backup-2026.11.20-22.33.25.txt"),
      await fixture("success-linux.txt"),
    );
    await writeFile(
      join(dir, "Log-backup-2026.11.20-22.40.10.txt"),
      await fixture("failure-windows.txt"),
    );
    await writeFile(join(dir, "Log.txt"), await fixture("success-linux.txt"));
    await writeFile(join(dir, "Other.txt"), await fixture("failure-clang.txt"));
    const paths = await projectPathsInUbtLogs(dir);
    expect(paths.sort()).toEqual([
      "/home/user/Documents/Unreal Projects/Orbit/Orbit.uproject",
      "C:\\Users\\user\\Documents\\Unreal Projects\\Orbit\\Orbit.uproject",
    ]);
  });

  it("reads only the newest 20 backups", async () => {
    const dir = await tempDir();
    for (let i = 0; i < 22; i += 1) {
      const file = join(dir, `Log-backup-${String(i).padStart(2, "0")}.txt`);
      await writeFile(
        file,
        `Command line: UnrealBuildTool.dll E Linux -Project=/p/P${i}.uproject\n`,
      );
      await utimes(file, new Date(2026, 0, 1, 0, i), new Date(2026, 0, 1, 0, i));
    }
    const paths = await projectPathsInUbtLogs(dir);
    expect(paths).toHaveLength(20);
    expect(paths).not.toContain("/p/P0.uproject");
    expect(paths).not.toContain("/p/P1.uproject");
    expect(paths).toContain("/p/P21.uproject");
  });

  it("returns nothing for a missing directory", async () => {
    const dir = await tempDir();
    expect(await projectPathsInUbtLogs(join(dir, "gone"))).toEqual([]);
  });

  it("puts each platform's log first", () => {
    expect(
      ubtLogCandidates({
        platform: "win32",
        home: "C:\\Users\\user",
        localAppData: "C:\\Users\\user\\AppData\\Local",
        engineDirs: ["D:\\UE"],
      }),
    ).toEqual([
      "C:\\Users\\user\\AppData\\Local\\UnrealBuildTool\\Log.txt",
      "D:\\UE\\Engine\\Programs\\UnrealBuildTool\\Log.txt",
    ]);
    expect(
      ubtLogCandidates({ platform: "linux", home: "/home/user", engineDirs: ["/opt/ue"] }),
    ).toEqual([
      "/home/user/.config/Epic/UnrealBuildTool/Log.txt",
      "/opt/ue/Engine/Programs/UnrealBuildTool/Log.txt",
    ]);
    expect(ubtLogCandidates({ platform: "darwin", home: "/Users/user" })).toEqual([
      "/Users/user/Library/Application Support/Epic/UnrealBuildTool/Log.txt",
    ]);
  });
});
