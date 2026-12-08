import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { enforceDevUnsignedCapabilityLock } from "../src/core/communityPublisherKeys.ts";
import { PluginManifestSchema } from "../src/core/pluginSdk.ts";
import { inspectWasmBinary } from "../src/core/wasmPluginHost.ts";
import {
  classifyWasmtimeCapabilities,
  computeBinarySha256,
  getWasmtimeInstallGuidance,
  locateWasmtime,
  parseWasmtimeVersionOutput,
  verifyBinarySha256,
  type WasmtimeExecFileFn,
} from "../src/core/wasmtimeLocator.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const CLI_PATH = join(REPO_ROOT, "scripts", "create-wasm-plugin.mjs");

const HOST_WASMTIME_PROBE = await locateWasmtime({ computeSha256: false });
const HAS_HOST_WASMTIME =
  HOST_WASMTIME_PROBE.ok && Boolean(HOST_WASMTIME_PROBE.binaryPath);

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

function flipFirstHexChar(hex: string): string {
  const first = hex[0]?.toLowerCase() === "a" ? "b" : "a";
  return `${first}${hex.slice(1)}`;
}

describe("T-3b WASI 0.2/0.3 Developer SDK & wasmtimeLocator", () => {
  describe("wasmtimeLocator — live host wasmtime verification", () => {
    it.skipIf(!HAS_HOST_WASMTIME)("discovers real host wasmtime (51.0.1), classifies WASI 0.2+0.3, and verifies SHA-256 end-to-end", async () => {
      const located = await locateWasmtime();

      expect(located.ok, located.reason ?? "expected host wasmtime").toBe(true);
      expect(located.found).toBe(true);
      expect(located.binaryPath).toBeTruthy();
      expect(located.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(located.parsedVersion?.major).toBeGreaterThanOrEqual(46);
      expect(located.wasi02Supported).toBe(true);
      expect(located.wasi03Supported).toBe(true);
      expect(located.wasi03DefaultEnabled).toBe(true);
      expect(located.capabilityTier).toBe("wasi-0.3");
      expect(located.supportedTargets).toEqual(["wasi-0.2", "wasi-0.3"]);

      // Verify streaming SHA-256 + constant-time verifyBinarySha256 + ~/.wasmtime/bin discovery
      // inside an isolated test home wrapping the real host wasmtime binary (respecting realHomeGuard).
      const fakeHome = await makeTempDir("astra-wasmtime-home-");
      const homeBinDir = join(fakeHome, ".wasmtime", "bin");
      await mkdir(homeBinDir, { recursive: true });
      const shimPath = join(homeBinDir, "wasmtime");
      const locatedBinary = must(located.binaryPath, "located.binaryPath");
      await writeFile(shimPath, `#!/usr/bin/env bash\nexec ${JSON.stringify(locatedBinary)} "$@"\n`, "utf8");
      await chmod(shimPath, 0o755);

      const directDigest = await computeBinarySha256(shimPath);
      expect(directDigest).toMatch(/^[0-9a-f]{64}$/);

      const fromHome = await locateWasmtime({
        homeDir: fakeHome,
        env: { HOME: fakeHome, PATH: "" },
        computeSha256: true,
      });
      expect(fromHome.ok).toBe(true);
      expect(fromHome.source).toBe("user-home");
      expect(fromHome.binaryPath).toBe(shimPath);
      expect(fromHome.version).toBe(located.version);
      expect(fromHome.wasi02Supported).toBe(true);
      expect(fromHome.wasi03Supported).toBe(true);
      expect(fromHome.sha256).toBe(directDigest);

      const verifyOk = await verifyBinarySha256(shimPath, directDigest.toUpperCase());
      expect(verifyOk.ok).toBe(true);
      expect(verifyOk.actualSha256).toBe(directDigest);

      const badDigest = flipFirstHexChar(directDigest);
      const verifyBad = await verifyBinarySha256(shimPath, badDigest);
      expect(verifyBad.ok).toBe(false);
      expect(verifyBad.reason).toMatch(/mismatch/i);

      const pinnedPass = await locateWasmtime({
        homeDir: fakeHome,
        env: { HOME: fakeHome, PATH: "" },
        expectedSha256: directDigest,
      });
      expect(pinnedPass.ok).toBe(true);
      expect(pinnedPass.checksumVerified).toBe(true);

      const pinnedFail = await locateWasmtime({
        homeDir: fakeHome,
        env: { HOME: fakeHome, PATH: "" },
        expectedSha256: badDigest,
      });
      expect(pinnedFail.ok).toBe(false);
      expect(pinnedFail.checksumVerified).toBe(false);
      expect(pinnedFail.reason).toMatch(/mismatch/i);

      // Also verify real binary digest against repository's compiled reference component
      const exampleWasm = join(REPO_ROOT, "examples", "wasm-plugin", "plugin.wasm");
      const exampleManifest = JSON.parse(
        await readFile(join(REPO_ROOT, "examples", "wasm-plugin", "manifest.template.json"), "utf8"),
      ) as { sha256: string };
      const exampleVerify = await verifyBinarySha256(exampleWasm, exampleManifest.sha256);
      expect(exampleVerify.ok).toBe(true);
    });
  });

  describe("wasmtimeLocator — cross-platform search order, version classifier & guidance", () => {
    const fakeDigest = "a".repeat(64);
    const makeMockExec =
      (versionLine: string): WasmtimeExecFileFn =>
      (_file, _args, _opts, cb) => {
        cb(null, versionLine, "");
      };

    it("parses version strings and classifies WASI 0.2 (>=24) and WASI 0.3 (>=42, recommended >=46)", () => {
      const p51 = must(parseWasmtimeVersionOutput("wasmtime 51.0.1 (af889753a 2026-12-04)"), "p51");
      expect(p51).toMatchObject({
        version: "51.0.1",
        major: 51,
        minor: 0,
        patch: 1,
        commit: "af889753a",
      });
      expect(classifyWasmtimeCapabilities(p51)).toEqual({
        wasi02Supported: true,
        wasi03Supported: true,
        wasi03DefaultEnabled: true,
        supportedTargets: ["wasi-0.2", "wasi-0.3"],
        tier: "wasi-0.3",
      });

      const p42 = must(parseWasmtimeVersionOutput("wasmtime-cli 42.0.0"), "p42");
      expect(classifyWasmtimeCapabilities(p42)).toEqual({
        wasi02Supported: true,
        wasi03Supported: true,
        wasi03DefaultEnabled: false,
        supportedTargets: ["wasi-0.2", "wasi-0.3"],
        tier: "wasi-0.3",
      });

      const p24 = must(parseWasmtimeVersionOutput("wasmtime 24.0.2"), "p24");
      expect(classifyWasmtimeCapabilities(p24)).toEqual({
        wasi02Supported: true,
        wasi03Supported: false,
        wasi03DefaultEnabled: false,
        supportedTargets: ["wasi-0.2"],
        tier: "wasi-0.2",
      });

      const p23 = must(parseWasmtimeVersionOutput("wasmtime 23.0.1"), "p23");
      expect(classifyWasmtimeCapabilities(p23)).toEqual({
        wasi02Supported: false,
        wasi03Supported: false,
        wasi03DefaultEnabled: false,
        supportedTargets: [],
        tier: "unsupported",
      });
    });

    it("enforces strict search precedence: explicit -> bundled -> ~/.wasmtime/bin -> PATH", async () => {
      const explicitBin = "/opt/custom/wasmtime";
      const bundledDir = "/opt/astra/resources";
      const bundledBin = "/opt/astra/resources/bin/wasmtime";
      const homeBin = "/home/tester/.wasmtime/bin/wasmtime";
      const pathBin = "/usr/local/bin/wasmtime";
      const present = new Set([explicitBin, bundledBin, homeBin, pathBin]);

      const common = {
        platform: "linux" as const,
        arch: "x64",
        homeDir: "/home/tester",
        bundledAppDir: bundledDir,
        env: { HOME: "/home/tester", PATH: "/usr/local/bin:/usr/bin" },
        isRegularFile: (p: string) => present.has(p),
        runExecFile: makeMockExec("wasmtime 51.0.1 (abc1234 2026-12-04)"),
        hashFile: async () => fakeDigest,
      };

      // 1. Explicit wins over all
      const r1 = await locateWasmtime({ ...common, explicitPath: explicitBin });
      expect(r1.ok).toBe(true);
      expect(r1.source).toBe("explicit");
      expect(r1.binaryPath).toBe(explicitBin);

      // 2. Bundled wins when no explicit path
      const r2 = await locateWasmtime(common);
      expect(r2.ok).toBe(true);
      expect(r2.source).toBe("bundled");
      expect(r2.binaryPath).toBe(bundledBin);

      // 3. ~/.wasmtime/bin wins when bundled is absent
      present.delete(bundledBin);
      const r3 = await locateWasmtime(common);
      expect(r3.ok).toBe(true);
      expect(r3.source).toBe("user-home");
      expect(r3.binaryPath).toBe(homeBin);

      // 4. PATH used when bundled and ~/.wasmtime/bin are absent
      present.delete(homeBin);
      const r4 = await locateWasmtime(common);
      expect(r4.ok).toBe(true);
      expect(r4.source).toBe("path");
      expect(r4.binaryPath).toBe(pathBin);

      // Explicit missing fails closed (NEVER silently falls back to PATH!)
      const rMissingExplicit = await locateWasmtime({
        ...common,
        explicitPath: "/nonexistent/wasmtime",
      });
      expect(rMissingExplicit.ok).toBe(false);
      expect(rMissingExplicit.source).toBe("explicit");
      expect(rMissingExplicit.reason).toMatch(/not found/i);
    });

    it("supports Windows (win32) and macOS (darwin) paths and rejects UNC / relative paths fail-closed", async () => {
      const winExe = "C:\\Users\\Alice\\.wasmtime\\bin\\wasmtime.exe";
      const winRes = await locateWasmtime({
        platform: "win32",
        arch: "x64",
        homeDir: "C:\\Users\\Alice",
        env: { USERPROFILE: "C:\\Users\\Alice", PATH: "C:\\Windows\\System32;C:\\Tools" },
        isRegularFile: (p) => p === winExe,
        runExecFile: makeMockExec("wasmtime 51.0.1"),
        hashFile: async () => fakeDigest,
        checksumManifest: { "51.0.1:win32-x64": fakeDigest },
      });
      expect(winRes.ok).toBe(true);
      expect(winRes.source).toBe("user-home");
      expect(winRes.binaryPath).toBe(winExe);
      expect(winRes.checksumVerified).toBe(true);

      // Reject UNC and relative explicit paths on Windows
      const uncRes = await locateWasmtime({
        platform: "win32",
        explicitPath: "\\\\fileserver\\share\\wasmtime.exe",
        isRegularFile: () => true,
        runExecFile: makeMockExec("wasmtime 51.0.1"),
        hashFile: async () => fakeDigest,
      });
      expect(uncRes.ok).toBe(false);
      expect(uncRes.reason).toMatch(/network\/UNC/i);

      const relRes = await locateWasmtime({
        platform: "linux",
        explicitPath: "./wasmtime",
        isRegularFile: () => true,
        runExecFile: makeMockExec("wasmtime 51.0.1"),
        hashFile: async () => fakeDigest,
      });
      expect(relRes.ok).toBe(false);
      expect(relRes.reason).toMatch(/absolute local path/i);

      // macOS Homebrew on PATH
      const macExe = "/opt/homebrew/bin/wasmtime";
      const macRes = await locateWasmtime({
        platform: "darwin",
        arch: "arm64",
        homeDir: "/Users/alice",
        env: { HOME: "/Users/alice", PATH: "/opt/homebrew/bin:/usr/bin" },
        isRegularFile: (p) => p === macExe,
        runExecFile: makeMockExec("wasmtime 44.0.0"),
        hashFile: async () => fakeDigest,
      });
      expect(macRes.ok).toBe(true);
      expect(macRes.source).toBe("path");
      expect(macRes.binaryPath).toBe(macExe);
      expect(macRes.wasi02Supported).toBe(true);
      expect(macRes.wasi03Supported).toBe(true);
    });

    it("fails closed on old versions and returns truthful per-OS install/upgrade guidance (zero hidden downloads)", async () => {
      const oldRes = await locateWasmtime({
        platform: "linux",
        homeDir: "/home/tester",
        env: { HOME: "/home/tester", PATH: "" },
        isRegularFile: (p) => p === "/home/tester/.wasmtime/bin/wasmtime",
        runExecFile: makeMockExec("wasmtime 23.0.0"),
        hashFile: async () => fakeDigest,
      });
      expect(oldRes.ok).toBe(false);
      expect(oldRes.wasi02Supported).toBe(false);
      expect(oldRes.wasi03Supported).toBe(false);
      expect(oldRes.guidance?.action).toBe("upgrade");
      expect(oldRes.guidance?.autoDownloadSupported).toBe(false);

      const wasi02Only = await locateWasmtime({
        platform: "linux",
        homeDir: "/home/tester",
        env: { HOME: "/home/tester", PATH: "" },
        requireTarget: "wasi-0.3",
        isRegularFile: (p) => p === "/home/tester/.wasmtime/bin/wasmtime",
        runExecFile: makeMockExec("wasmtime 30.0.0"),
        hashFile: async () => fakeDigest,
      });
      expect(wasi02Only.ok).toBe(false);
      expect(wasi02Only.wasi02Supported).toBe(true);
      expect(wasi02Only.wasi03Supported).toBe(false);
      expect(wasi02Only.guidance?.action).toBe("upgrade");

      for (const plat of ["linux", "darwin", "win32"] as const) {
        const g = getWasmtimeInstallGuidance(plat);
        expect(g.platform).toBe(plat);
        expect(g.action).toBe("install");
        expect(g.autoDownloadSupported).toBe(false);
        expect(g.commands.length).toBeGreaterThan(0);
      }
      expect(getWasmtimeInstallGuidance("win32").commands.join("\n")).toContain("winget");
      expect(getWasmtimeInstallGuidance("darwin").commands.join("\n")).toContain("brew");
      expect(getWasmtimeInstallGuidance("linux").commands.join("\n")).toContain("wasmtime.dev/install.sh");
    });

    it("keeps src/core/wasmtimeLocator.ts strictly read-only (zero writeFileSync or plain rename)", () => {
      const src = readFileSync(join(REPO_ROOT, "src", "core", "wasmtimeLocator.ts"), "utf8");
      expect(src).not.toMatch(/\bwriteFileSync\b/);
      expect(src).not.toMatch(/(?<![\w.])rename(?:Sync)?\(/);
    });
  });

  describe("scripts/create-wasm-plugin.mjs — live CLI scaffold & real wasmtime 51.0.1 execution", () => {
    it("rejects path traversal and invalid slugs fail-closed without writing files", async () => {
      const base = await makeTempDir("astra-wasm-sdk-bad-");
      const badSlugs = ["../escape", "foo/bar", "foo\\bar", "UpperCase", "a", "con", "bad:slug", "end."];
      for (const slug of badSlugs) {
        const target = join(base, "out");
        const failed = await execFileAsync(process.execPath, [
          CLI_PATH,
          "--name",
          slug,
          "--lang",
          "wat",
          "--out",
          target,
        ]).then(
          () => false,
          () => true,
        );
        expect(failed, `Expected slug "${slug}" to be rejected`).toBe(true);
        expect(existsSync(target)).toBe(false);
      }
    });

    it("scaffolds WAT plugin for WASI 0.3 & 0.2, validates manifest/dev-unsigned lock, and executes LIVE on host wasmtime 51.0.1", async () => {
      for (const wasiVer of ["0.3", "0.2"] as const) {
        const slug = wasiVer === "0.3" ? "demo-wat-p3" : "demo-wat-p2";
        const expectedTarget = wasiVer === "0.3" ? "wasi-0.3" : "wasi-0.2";
        const outDir = join(await makeTempDir(`astra-wasm-wat-${wasiVer}-`), slug);

        const cliRes = await execFileAsync(process.execPath, [
          CLI_PATH,
          "--name",
          slug,
          "--wasi",
          wasiVer,
          "--lang",
          "wat",
          "--out",
          outDir,
        ]);
        expect(cliRes.stdout).toContain(`Scaffolded Astra WASM plugin "${slug}"`);

        const manifestRaw = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8")) as unknown;
        const manifest = PluginManifestSchema.parse(manifestRaw);
        expect(manifest.id).toBe(slug);
        expect(manifest.runtime).toBe("wasm");
        expect(manifest.wasiTarget).toBe(expectedTarget);
        expect(manifest.defaultEnabled).toBe(false);
        expect(manifest.permissions).toEqual(["register_tool"]);

        // Must pass Astra's dev-unsigned capability lock (zero network/secrets)
        expect(() => enforceDevUnsignedCapabilityLock(manifest)).not.toThrow();

        // Binary integrity & header check
        const wasmBytes = await readFile(join(outDir, "plugin.wasm"));
        expect(inspectWasmBinary(wasmBytes)).toEqual({
          ok: true,
          format: "core-module",
          byteLength: wasmBytes.byteLength,
        });
        const actualSha = createHash("sha256").update(wasmBytes).digest("hex");
        expect(manifest.sha256).toBe(actualSha);

        const watText = await readFile(join(outDir, "plugin.wat"), "utf8");
        expect(watText).toContain("wasi_snapshot_preview1");
        expect(existsSync(join(outDir, "wit", "astra-plugin.wit"))).toBe(true);
        expect(existsSync(join(outDir, "README.md"))).toBe(true);

        // Execute BOTH plugin.wat AND plugin.wasm LIVE against host wasmtime when installed
        // (GitHub ubuntu-latest runners do not preinstall wasmtime; scaffold & integrity checks above still run unconditionally).
        const hostLocator = await locateWasmtime({ computeSha256: false });
        if (hostLocator.ok && hostLocator.binaryPath) {
          const hostWasmtimeBin = hostLocator.binaryPath;
          const sandboxArgs = [
            "run",
            "-C",
            "cache=n",
            "-S",
            "cli=y",
            "-S",
            wasiVer === "0.3" ? "p3=y" : "p3=n",
            "-S",
            "inherit-env=n",
            "-S",
            "inherit-network=n",
            "-S",
            "allow-ip-name-lookup=n",
            "-S",
            "tcp=n",
            "-S",
            "udp=n",
            "-W",
            "component-model=y",
            "-W",
            wasiVer === "0.3" ? "component-model-async=y" : "component-model-async=n",
          ];

          for (const entryFile of ["plugin.wat", "plugin.wasm"] as const) {
            const runRes = await execFileAsync(hostWasmtimeBin, [
              ...sandboxArgs,
              "--",
              join(outDir, entryFile),
            ]);
            const parsed = JSON.parse(runRes.stdout.trim()) as {
              protocol: string;
              kind: string;
              ok: boolean;
              result: { plugin: string; wasiTarget: string; message: string };
            };
            expect(parsed).toEqual({
              protocol: "astra-wasm-v1",
              kind: "result",
              ok: true,
              result: {
                plugin: slug,
                wasiTarget: expectedTarget,
                message: `hello from ${slug}`,
              },
            });
          }
        }
      }
    });

    it("scaffolds Rust and TypeScript templates matching wit/astra-plugin.wit and refuses non-empty overwrites without --force", async () => {
      const rustDir = join(await makeTempDir("astra-wasm-rust-"), "my-rust-pack");
      await execFileAsync(process.execPath, [
        CLI_PATH,
        "--name",
        "my-rust-pack",
        "--wasi",
        "0.3",
        "--lang",
        "rust",
        "--out",
        rustDir,
      ]);
      const rustManifest = PluginManifestSchema.parse(
        JSON.parse(await readFile(join(rustDir, "manifest.json"), "utf8")),
      );
      expect(rustManifest.wasiTarget).toBe("wasi-0.3");
      expect(() => enforceDevUnsignedCapabilityLock(rustManifest)).not.toThrow();
      expect(await readFile(join(rustDir, "Cargo.toml"), "utf8")).toContain('name = "my_rust_pack"');
      expect(await readFile(join(rustDir, "src", "lib.rs"), "utf8")).toContain("astra:plugin@0.3.0");
      expect(existsSync(join(rustDir, "src", "main.rs"))).toBe(true);

      // Refuses overwriting non-empty directory without --force
      const overwriteBlocked = await execFileAsync(process.execPath, [
        CLI_PATH,
        "--name",
        "my-rust-pack",
        "--wasi",
        "0.3",
        "--lang",
        "rust",
        "--out",
        rustDir,
      ]).then(
        () => false,
        () => true,
      );
      expect(overwriteBlocked).toBe(true);

      // Succeeds with --force
      await expect(
        execFileAsync(process.execPath, [
          CLI_PATH,
          "--name",
          "my-rust-pack",
          "--wasi",
          "0.3",
          "--lang",
          "rust",
          "--out",
          rustDir,
          "--force",
        ]),
      ).resolves.toBeDefined();

      // TypeScript template (WASI 0.2)
      const tsDir = join(await makeTempDir("astra-wasm-ts-"), "my-ts-pack");
      await execFileAsync(process.execPath, [
        CLI_PATH,
        "--name",
        "my-ts-pack",
        "--wasi",
        "0.2",
        "--lang",
        "ts",
        "--out",
        tsDir,
      ]);
      const tsManifest = PluginManifestSchema.parse(
        JSON.parse(await readFile(join(tsDir, "manifest.json"), "utf8")),
      );
      expect(tsManifest.wasiTarget).toBe("wasi-0.2");
      expect(() => enforceDevUnsignedCapabilityLock(tsManifest)).not.toThrow();
      const tsSource = await readFile(join(tsDir, "src", "plugin.ts"), "utf8");
      expect(tsSource).toContain("astra-plugin-wasi02");
      expect(tsSource).toContain("export const handlerSync");
      expect(await readFile(join(tsDir, "package.json"), "utf8")).toContain("jco componentize");
    });

    it("documents all core SDK, locator, sandbox, and trust-tier workflows in docs/WASM_PLUGIN_SDK.md", () => {
      const doc = readFileSync(join(REPO_ROOT, "docs", "WASM_PLUGIN_SDK.md"), "utf8");
      for (const keyword of [
        "create-wasm-plugin.mjs",
        "wasmtimeLocator",
        "WASI 0.2",
        "WASI 0.3",
        "0 `--dir`",
        "EncryptedStore",
        "LocalEmbedder",
        "WebSocket",
        "dev-unsigned",
        "Ed25519",
      ]) {
        expect(doc).toContain(keyword);
      }
    });
  });
});
