// A caller that asks for platform "linux" or "darwin" must get POSIX path rules even when the
// process runs on Windows. Here `node:path` is replaced by its win32 flavour, as it is on a
// Windows host, so the check holds on every machine.
import type * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof NodePath>("node:path");
  return { ...actual.win32, posix: actual.posix, win32: actual.win32, default: actual.win32 };
});

const { buildScrubbedProbeEnv, locateAstraWasmHost, locateWasmtime } =
  await import("../src/core/wasmtimeLocator.ts");

const exec = (banner: string) =>
  ((
    _f: string,
    _a: readonly string[],
    _o: unknown,
    cb: (e: null, o: string, s: string) => void,
  ) => {
    cb(null, banner, "");
  }) as never;

describe("wasmtime locator follows the requested platform, not the host's path rules", () => {
  it("joins bundled paths with forward slashes for a linux request", async () => {
    const bundled = "/opt/astra/resources/bin/wasmtime";
    const seen: string[] = [];
    const r = await locateWasmtime({
      platform: "linux",
      arch: "x64",
      homeDir: "/home/tester",
      bundledAppDir: "/opt/astra/resources",
      env: { PATH: "/usr/bin" },
      isRegularFile: (p: string) => {
        seen.push(p);
        return p === bundled;
      },
      runExecFile: exec("wasmtime 51.0.1 (abc1234 2026-12-04)"),
      requireChecksumPin: false,
    });
    expect(seen.every((p) => !p.includes("\\"))).toBe(true);
    expect(r.source).toBe("bundled");
    expect(r.binaryPath).toBe(bundled);
  });

  it("looks only at absolute POSIX directories on a linux PATH", async () => {
    const seen: string[] = [];
    await locateWasmtime({
      platform: "linux",
      arch: "x64",
      homeDir: "/home/tester",
      env: { PATH: "/usr/local/bin:relative/dir:/usr/bin" },
      isRegularFile: (p: string) => {
        seen.push(p);
        return false;
      },
      runExecFile: exec(""),
    });
    expect(seen).toContain("/usr/local/bin/wasmtime");
    expect(seen).toContain("/usr/bin/wasmtime");
    expect(seen.every((p) => p.startsWith("/") && !p.includes("\\"))).toBe(true);
  });

  it("does not take a backslash path as absolute for a darwin request", async () => {
    const seen: string[] = [];
    await locateWasmtime({
      platform: "darwin",
      arch: "arm64",
      homeDir: "\\Users\\u",
      env: { PATH: "\\Users\\u\\bin" },
      isRegularFile: (p: string) => {
        seen.push(p);
        return false;
      },
      runExecFile: exec(""),
    });
    // Only the fixed Homebrew and system directories are tried, never a backslash path.
    expect(seen.every((p) => p.startsWith("/") && !p.includes("\\"))).toBe(true);
  });

  it("does the same for the astra-wasm-host sidecar", async () => {
    const bundled = "/opt/astra/resources/bin/astra-wasm-host";
    const r = await locateAstraWasmHost({
      platform: "linux",
      arch: "x64",
      bundledAppDir: "/opt/astra/resources",
      env: { PATH: "/usr/bin" },
      isRegularFile: (p: string) => p === bundled,
      runExecFile: exec("astra-wasm-host 0.4.0 (wasi-0.2; protocol=AWHF/1+ndjson)\n"),
      requireTarget: "wasi-0.2",
    });
    expect(r.source).toBe("bundled");
    expect(r.binaryPath).toBe(bundled);
  });

  it("keeps a POSIX TMPDIR in the scrubbed env for linux", () => {
    expect(buildScrubbedProbeEnv("linux", { TMPDIR: "/tmp/x" })["TMPDIR"]).toBe("/tmp/x");
    expect(buildScrubbedProbeEnv("linux", { TMPDIR: "C:\\Temp" })["TMPDIR"]).toBeUndefined();
  });
});
