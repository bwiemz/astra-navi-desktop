import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildElectronInstallEnv,
  ensureElectronBinary,
  expectedElectronRelativePath,
  inspectElectronBinary,
} from "../scripts/ensure-electron.ts";
import {
  parseStartDesktopArgs,
  resolveDesktopLaunchSpec,
  stripElectronRunAsNode,
} from "../scripts/start-desktop.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function scaffoldElectronPkg(
  root: string,
  options: {
    version?: string;
    pathTxt?: string | null;
    distVersion?: string | null;
    binaryRelPath?: string | null;
    executable?: boolean;
    includeInstallJs?: boolean;
  } = {},
): string {
  const pkgDir = join(root, "node_modules", "electron");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "electron", version: options.version ?? "45.4.1" }),
    "utf8",
  );
  if (options.includeInstallJs !== false) {
    writeFileSync(join(pkgDir, "install.js"), "// stub install.js\n", "utf8");
  }
  if (typeof options.pathTxt === "string") {
    writeFileSync(join(pkgDir, "path.txt"), options.pathTxt, "utf8");
  }
  if (typeof options.distVersion === "string") {
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(join(pkgDir, "dist", "version"), options.distVersion, "utf8");
  }
  if (typeof options.binaryRelPath === "string") {
    const binPath = join(pkgDir, "dist", options.binaryRelPath);
    mkdirSync(resolve(binPath, ".."), { recursive: true });
    writeFileSync(binPath, "#!/bin/sh\nexit 0\n", "utf8");
    if (process.platform !== "win32") {
      chmodSync(binPath, options.executable === false ? 0o644 : 0o755);
    }
  }
  return pkgDir;
}

describe("P1-1: Electron binary provisioning & cross-platform launcher", () => {
  it("preserves ignore-scripts=true in .npmrc and uses cross-platform start scripts in package.json", () => {
    const npmrc = readFileSync(join(REPO_ROOT, ".npmrc"), "utf8");
    expect(npmrc).toMatch(/^\s*ignore-scripts\s*=\s*true\s*$/m);

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["start"]).toBe("node scripts/start-desktop.ts");
    expect(pkg.scripts["start"]).not.toContain("env -u");
    expect(pkg.scripts["import-model"]).toBe("node scripts/start-desktop.ts --import-model");
    expect(pkg.scripts["import-model"]).not.toContain("env -u");
    expect(pkg.scripts["setup:electron"]).toBe("node scripts/ensure-electron.ts");
  });

  it("maps Windows, macOS, and Linux platform executable paths accurately", () => {
    expect(expectedElectronRelativePath("linux")).toBe("electron");
    expect(expectedElectronRelativePath("win32")).toBe("electron.exe");
    expect(expectedElectronRelativePath("darwin")).toBe("Electron.app/Contents/MacOS/Electron");
    expect(() => expectedElectronRelativePath("aix")).toThrow(/not available on platform/);
  });

  it("strips ELECTRON_RUN_AS_NODE case-insensitively without mutating input env", () => {
    const input: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "1",
      electron_run_as_node: "1",
      Electron_Run_As_Node: "true",
      KEEP_ME: "yes",
    };
    const cleaned = stripElectronRunAsNode(input);
    expect(cleaned["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(cleaned["electron_run_as_node"]).toBeUndefined();
    expect(cleaned["Electron_Run_As_Node"]).toBeUndefined();
    expect(cleaned["KEEP_ME"]).toBe("yes");
    expect(cleaned["PATH"]).toBe("/usr/bin");
    expect(input["ELECTRON_RUN_AS_NODE"]).toBe("1");

    const installEnv = buildElectronInstallEnv(input, { noCache: true });
    expect(installEnv["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(installEnv["force_no_cache"]).toBe("true");
  });

  it("detects clean ignore-scripts=true installs (missing path.txt and dist binary) across platforms", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "astranavi-elec-prov-"));
    try {
      scaffoldElectronPkg(tmp, { pathTxt: null, binaryRelPath: null });

      for (const platform of ["linux", "win32", "darwin"] as const) {
        const status = inspectElectronBinary({ appRoot: tmp, platform, env: {} });
        expect(status.installed).toBe(false);
        expect(status.executable).toBe(false);
        expect(status.pathTxtValue).toBeNull();
        expect(status.expectedRelativePath).toBe(expectedElectronRelativePath(platform));
        expect(status.binaryPath).toBe(
          join(tmp, "node_modules", "electron", "dist", expectedElectronRelativePath(platform)),
        );
        expect(status.reason).toContain("ignore-scripts=true");
      }

      const dryCheck = ensureElectronBinary({
        appRoot: tmp,
        platform: "linux",
        env: {},
        checkOnly: true,
      });
      expect(dryCheck.ok).toBe(false);
      expect(dryCheck.provisioned).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects path traversal in path.txt and detects version or platform mismatch", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "astranavi-elec-sec-"));
    try {
      scaffoldElectronPkg(tmp, {
        version: "45.4.1",
        pathTxt: "../../evil-bin",
        distVersion: "v45.4.1",
      });
      const traversal = inspectElectronBinary({ appRoot: tmp, platform: "linux", env: {} });
      expect(traversal.installed).toBe(false);
      expect(traversal.reason).toMatch(/unsafe path\.txt/i);

      scaffoldElectronPkg(tmp, {
        version: "45.4.1",
        pathTxt: "electron.exe",
        distVersion: "v45.4.1",
        binaryRelPath: "electron.exe",
      });
      const wrongPlatform = inspectElectronBinary({ appRoot: tmp, platform: "linux", env: {} });
      expect(wrongPlatform.installed).toBe(false);
      expect(wrongPlatform.reason).toContain('instead of "electron"');

      scaffoldElectronPkg(tmp, {
        version: "45.4.1",
        pathTxt: "electron",
        distVersion: "v44.0.0",
        binaryRelPath: "electron",
      });
      const versionMismatch = inspectElectronBinary({ appRoot: tmp, platform: "linux", env: {} });
      expect(versionMismatch.installed).toBe(false);
      expect(versionMismatch.reason).toMatch(/version mismatch/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("provisions Electron when missing, verifies resulting executable, and skips when already ready unless --force", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "astranavi-elec-run-"));
    try {
      const pkgDir = scaffoldElectronPkg(tmp, {
        version: "45.4.1",
        pathTxt: null,
        binaryRelPath: null,
      });

      const runInstall = vi.fn((installScript: string, opts: { cwd: string; env: NodeJS.ProcessEnv }) => {
        expect(installScript).toBe(join(pkgDir, "install.js"));
        expect(opts.cwd).toBe(pkgDir);
        expect(opts.env["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
        // Simulate what node_modules/electron/install.js writes upon extraction.
        mkdirSync(join(pkgDir, "dist"), { recursive: true });
        writeFileSync(join(pkgDir, "dist", "version"), "v45.4.1", "utf8");
        const rel = expectedElectronRelativePath("linux");
        const bin = join(pkgDir, "dist", rel);
        writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
        if (process.platform !== "win32") chmodSync(bin, 0o755);
        writeFileSync(join(pkgDir, "path.txt"), rel, "utf8");
        return { status: 0 };
      });

      const first = ensureElectronBinary({
        appRoot: tmp,
        platform: "linux",
        env: { ELECTRON_RUN_AS_NODE: "1" },
        runInstall,
      });
      expect(first.ok).toBe(true);
      expect(first.provisioned).toBe(true);
      expect(first.status.installed).toBe(true);
      expect(first.status.executable).toBe(true);
      expect(runInstall).toHaveBeenCalledTimes(1);

      // Second call without --force must be a fast no-op.
      const second = ensureElectronBinary({
        appRoot: tmp,
        platform: "linux",
        env: {},
        runInstall,
      });
      expect(second.ok).toBe(true);
      expect(second.provisioned).toBe(false);
      expect(runInstall).toHaveBeenCalledTimes(1);

      // Third call with --force clears markers and re-runs installer cleanly.
      const forced = ensureElectronBinary({
        appRoot: tmp,
        platform: "linux",
        env: {},
        force: true,
        runInstall,
      });
      expect(forced.ok).toBe(true);
      expect(forced.provisioned).toBe(true);
      expect(runInstall).toHaveBeenCalledTimes(2);
      expect(existsSync(join(pkgDir, "path.txt"))).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("recognizes valid Windows and macOS layouts and reports clean failure diagnostics when install fails", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "astranavi-elec-os-"));
    try {
      const winRoot = join(tmp, "win");
      scaffoldElectronPkg(winRoot, {
        version: "45.4.1",
        pathTxt: "electron.exe",
        distVersion: "v45.4.1",
        binaryRelPath: "electron.exe",
      });
      const winStatus = inspectElectronBinary({ appRoot: winRoot, platform: "win32", env: {} });
      expect(winStatus.installed).toBe(true);
      expect(winStatus.binaryPath).toBe(
        join(winRoot, "node_modules", "electron", "dist", "electron.exe"),
      );

      const macRoot = join(tmp, "mac");
      scaffoldElectronPkg(macRoot, {
        version: "45.4.1",
        pathTxt: "Electron.app/Contents/MacOS/Electron",
        distVersion: "v45.4.1",
        binaryRelPath: "Electron.app/Contents/MacOS/Electron",
      });
      const macStatus = inspectElectronBinary({ appRoot: macRoot, platform: "darwin", env: {} });
      expect(macStatus.installed).toBe(true);
      expect(macStatus.binaryPath).toBe(
        join(
          macRoot,
          "node_modules",
          "electron",
          "dist",
          "Electron.app",
          "Contents",
          "MacOS",
          "Electron",
        ),
      );

      const failRoot = join(tmp, "fail");
      scaffoldElectronPkg(failRoot, { pathTxt: null, binaryRelPath: null });
      const failed = ensureElectronBinary({
        appRoot: failRoot,
        platform: "linux",
        env: {},
        runInstall: () => ({ status: 1, stderr: "network unreachable" }),
      });
      expect(failed.ok).toBe(false);
      expect(failed.provisioned).toBe(false);
      expect(failed.message).toContain("network unreachable");
      expect(failed.message).toContain("ELECTRON_MIRROR");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("resolves cross-platform start-desktop launch specs for preview, built, and import-model modes", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "1",
      CUSTOM_FLAG: "ok",
    };

    const preview = resolveDesktopLaunchSpec({
      appRoot: "/workspace/app",
      mode: "preview",
      env: baseEnv,
      nodeExecPath: "/usr/bin/node",
      extraArgs: ["--foo"],
    });
    expect(preview.command).toBe("/usr/bin/node");
    expect(preview.args).toEqual([
      resolve("/workspace/app", "node_modules", "electron-vite", "bin", "electron-vite.js"),
      "preview",
      "--foo",
    ]);
    expect(preview.env["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(preview.env["CUSTOM_FLAG"]).toBe("ok");
    expect(preview.buildFirst).toBe(false);

    const built = resolveDesktopLaunchSpec({
      appRoot: "/workspace/app",
      mode: "built",
      env: baseEnv,
      electronBinaryPath: "/workspace/app/node_modules/electron/dist/electron",
      extraArgs: ["--inspect"],
    });
    expect(built.command).toBe("/workspace/app/node_modules/electron/dist/electron");
    expect(built.args).toEqual([resolve("/workspace/app"), "--inspect"]);
    expect(built.env["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    expect(built.buildFirst).toBe(false);

    const importModel = resolveDesktopLaunchSpec({
      appRoot: "/workspace/app",
      mode: "import-model",
      env: baseEnv,
      electronBinaryPath: "C:\\app\\node_modules\\electron\\dist\\electron.exe",
      extraArgs: ["C:\\models\\chibi.pmx"],
    });
    expect(importModel.command).toBe("C:\\app\\node_modules\\electron\\dist\\electron.exe");
    expect(importModel.args).toEqual([
      resolve("/workspace/app"),
      "--import-model",
      "C:\\models\\chibi.pmx",
    ]);
    expect(importModel.buildFirst).toBe(true);
    expect(importModel.env["ELECTRON_RUN_AS_NODE"]).toBeUndefined();

    const parsed = parseStartDesktopArgs([
      "--import-model",
      "--no-build",
      "--no-ensure",
      "--app-root",
      "/tmp/staged",
      "--",
      "/tmp/model.pmx",
    ]);
    expect(parsed).toEqual({
      mode: "import-model",
      appRoot: "/tmp/staged",
      ensureElectron: false,
      buildFirst: false,
      quiet: false,
      help: false,
      extraArgs: ["/tmp/model.pmx"],
    });
  });
});
