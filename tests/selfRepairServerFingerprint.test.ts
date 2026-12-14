import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecFileVersionFn } from "../src/core/llamaRpcTunnel.ts";
import {
  fingerprintsMatch,
  readServerFingerprint,
  SERVER_FINGERPRINT_MAX_FILES,
  SERVER_FINGERPRINT_MAX_FOLDERS,
} from "../src/core/selfRepair/serverFingerprint.ts";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() ?? "", { recursive: true, force: true });
});

/** A server folder laid out as Ollama's is: the launcher, its libraries, and backends a folder down. */
async function serverFolder(): Promise<{ dir: string; bin: string }> {
  const dir = await mkdtemp(join(tmpdir(), "repair-fingerprint-"));
  dirs.push(dir);
  const bin = join(dir, "llama-server");
  await writeFile(bin, "launcher");
  await writeFile(join(dir, "libggml.so.0.24.0"), "ggml");
  await symlink("libggml.so.0.24.0", join(dir, "libggml.so"));
  await writeFile(join(dir, "ggml.dll"), "win");
  await writeFile(join(dir, "libmtl.dylib"), "mac");
  await writeFile(join(dir, "README.md"), "not a library");
  await mkdir(join(dir, "cuda_v13"));
  await writeFile(join(dir, "cuda_v13", "libggml-cuda.so"), "cuda");
  await writeFile(join(dir, "cuda_v13", "notes.txt"), "not a library");
  await mkdir(join(dir, "cuda_v13", "deeper"));
  await writeFile(join(dir, "cuda_v13", "deeper", "libfar.so"), "two folders down");
  return { dir, bin };
}

function versionSays(text: string): { run: ExecFileVersionFn; calls: string[][] } {
  const calls: string[][] = [];
  const run: ExecFileVersionFn = async (binaryPath, args) => {
    calls.push([binaryPath, ...args]);
    return { stdout: "", stderr: text };
  };
  return { run, calls };
}

const OLLAMA_VERSION =
  "version: 0.4.1-dev (build 1, commit 391fac164)\nbuilt with GNU 13.3.1 for Linux x86_64\n";

describe("readServerFingerprint", () => {
  it("reads the version line, the binary, and the libraries beside it and one folder down", async () => {
    const { bin } = await serverFolder();
    const { run, calls } = versionSays(OLLAMA_VERSION);
    const print = await readServerFingerprint(bin, { runVersion: run });
    expect(print?.version).toBe("version: 0.4.1-dev (build 1, commit 391fac164)");
    expect(print?.files.map((f) => f.name)).toEqual([
      "llama-server",
      "cuda_v13/libggml-cuda.so",
      "ggml.dll",
      "libggml.so",
      "libggml.so.0.24.0",
      "libmtl.dylib",
    ]);
    expect(calls).toEqual([[bin, "--version"]]);
  });

  it("follows a linked binary to the folder it really lives in", async () => {
    const { dir, bin } = await serverFolder();
    const elsewhere = await mkdtemp(join(tmpdir(), "repair-fingerprint-link-"));
    dirs.push(elsewhere);
    const link = join(elsewhere, "llama-server");
    await symlink(bin, link);
    const print = await readServerFingerprint(link, {
      runVersion: versionSays(OLLAMA_VERSION).run,
    });
    expect(print?.files[0]?.realPath).toBe(join(dir, "llama-server"));
    expect(print?.files.some((f) => f.name === "cuda_v13/libggml-cuda.so")).toBe(true);
  });

  it("with no line naming a version, keeps the first line, trimmed and cut short", async () => {
    const { bin } = await serverFolder();
    const print = await readServerFingerprint(bin, {
      runVersion: versionSays(`\n   b4567 ${"x".repeat(500)}\nsecond line\n`).run,
    });
    expect(print?.version.startsWith("b4567 x")).toBe(true);
    expect(print?.version.length).toBe(200);
  });

  it("is unreadable when the version run fails, says nothing, or the binary is gone", async () => {
    const { dir, bin } = await serverFolder();
    const failing: ExecFileVersionFn = async () => {
      throw new Error("exit 1");
    };
    expect(await readServerFingerprint(bin, { runVersion: failing })).toBeNull();
    expect(await readServerFingerprint(bin, { runVersion: versionSays(" \n\n").run })).toBeNull();
    expect(
      await readServerFingerprint(join(dir, "gone"), {
        runVersion: versionSays(OLLAMA_VERSION).run,
      }),
    ).toBeNull();
  });

  it("is unreadable past its file limit, rather than leave some out", async () => {
    const { dir, bin } = await serverFolder();
    for (let i = 0; i < SERVER_FINGERPRINT_MAX_FILES; i++)
      await writeFile(join(dir, `libextra${String(i)}.so`), "x");
    expect(
      await readServerFingerprint(bin, { runVersion: versionSays(OLLAMA_VERSION).run }),
    ).toBeNull();
  });
});

describe("readServerFingerprint, an install's bin and lib", () => {
  it("reads llama.cpp's own libraries from the lib folder beside bin, and only those", async () => {
    const root = await mkdtemp(join(tmpdir(), "repair-fingerprint-install-"));
    dirs.push(root);
    await mkdir(join(root, "bin"));
    await mkdir(join(root, "lib"));
    const bin = join(root, "bin", "llama-server");
    await writeFile(bin, "server");
    await writeFile(join(root, "lib", "libllama.so"), "llama");
    await writeFile(join(root, "lib", "libggml-cuda.so"), "cuda");
    await writeFile(join(root, "lib", "libz.so.1"), "someone else's");
    const { run } = versionSays(OLLAMA_VERSION);
    const before = await readServerFingerprint(bin, { runVersion: run });
    expect(before?.files.map((f) => f.name)).toEqual([
      "llama-server",
      "../lib/libggml-cuda.so",
      "../lib/libllama.so",
    ]);

    await writeFile(join(root, "lib", "libllama.so"), "a newer llama");
    expect(fingerprintsMatch(before, await readServerFingerprint(bin, { runVersion: run }))).toBe(
      false,
    );
    await writeFile(join(root, "lib", "libz.so.1"), "changed, and none of hers");
    const now = await readServerFingerprint(bin, { runVersion: run });
    expect(fingerprintsMatch(now, await readServerFingerprint(bin, { runVersion: run }))).toBe(
      true,
    );
  });

  it("is unreadable in a folder with more folders than a server's (a home folder)", async () => {
    const { dir, bin } = await serverFolder();
    for (let i = 0; i < SERVER_FINGERPRINT_MAX_FOLDERS; i++)
      await mkdir(join(dir, `f${String(i)}`));
    expect(
      await readServerFingerprint(bin, { runVersion: versionSays(OLLAMA_VERSION).run }),
    ).toBeNull();
  });
});

describe("fingerprintsMatch", () => {
  it("matches a second reading of the same server", async () => {
    const { bin } = await serverFolder();
    const { run } = versionSays(OLLAMA_VERSION);
    const a = await readServerFingerprint(bin, { runVersion: run });
    const b = await readServerFingerprint(bin, { runVersion: run });
    expect(a).not.toBeNull();
    expect(fingerprintsMatch(a, b)).toBe(true);
  });

  it.each([
    [
      "a library one folder down is replaced",
      async (dir: string) => {
        await writeFile(join(dir, "cuda_v13", "libggml-cuda.so"), "a newer cuda backend");
      },
    ],
    [
      "a library beside it only has its time changed",
      async (dir: string) => {
        await utimes(join(dir, "libggml.so.0.24.0"), new Date(2027, 0, 1), new Date(2027, 0, 1));
      },
    ],
    [
      "a library is added",
      async (dir: string) => {
        await writeFile(join(dir, "libnew.so"), "new");
      },
    ],
    [
      "the launcher is replaced",
      async (dir: string) => {
        await writeFile(join(dir, "llama-server"), "a newer launcher");
      },
    ],
    [
      "a link points somewhere new",
      async (dir: string) => {
        await writeFile(join(dir, "libggml.so.0.25.0"), "ggml");
        await rm(join(dir, "libggml.so"));
        await symlink("libggml.so.0.25.0", join(dir, "libggml.so"));
      },
    ],
  ])("does not match once %s", async (_what, change) => {
    const { dir, bin } = await serverFolder();
    const { run } = versionSays(OLLAMA_VERSION);
    const before = await readServerFingerprint(bin, { runVersion: run });
    await change(dir);
    const after = await readServerFingerprint(bin, { runVersion: run });
    expect(after).not.toBeNull();
    expect(fingerprintsMatch(before, after)).toBe(false);
  });

  it("does not match when only the version line differs", async () => {
    const { bin } = await serverFolder();
    const before = await readServerFingerprint(bin, {
      runVersion: versionSays(OLLAMA_VERSION).run,
    });
    const after = await readServerFingerprint(bin, {
      runVersion: versionSays("version: 0.4.2 (build 2, commit abc)\n").run,
    });
    expect(fingerprintsMatch(before, after)).toBe(false);
  });

  it("never matches an unreadable reading, not even another unreadable one (G23 T2)", async () => {
    const { bin } = await serverFolder();
    const read = await readServerFingerprint(bin, { runVersion: versionSays(OLLAMA_VERSION).run });
    expect(fingerprintsMatch(read, null)).toBe(false);
    expect(fingerprintsMatch(null, read)).toBe(false);
    expect(fingerprintsMatch(null, null)).toBe(false);
    expect(fingerprintsMatch(undefined, undefined)).toBe(false);
  });
});
