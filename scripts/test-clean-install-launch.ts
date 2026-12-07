#!/usr/bin/env node
/**
 * Real end-to-end clean-install launch verification for Astra Navi Desktop.
 *
 * Proves the complete clean-install lifecycle under `.npmrc` (`ignore-scripts=true`):
 *   1. Confirms `.npmrc` keeps `ignore-scripts=true` and `package.json` uses the
 *      cross-platform launcher (no Unix-only `env -u`).
 *   2. Stages an isolated copy of `node_modules/electron` with NO `path.txt` and NO
 *      `dist/` directory (exact post-`npm ci` state under `ignore-scripts=true`),
 *      leaving the repository's own `node_modules` and local Electron zip cache intact.
 *   3. Verifies both `scripts/ensure-electron.ts --check` and raw `scripts/start-desktop.ts --no-ensure`
 *      detect the missing binary and fail BEFORE provisioning.
 *   4. Runs `scripts/ensure-electron.ts` with `npm_config_ignore_scripts=true` and
 *      `ELECTRON_RUN_AS_NODE=1` to provision the real Electron binary cleanly.
 *   5. Launches the built app through `scripts/start-desktop.ts --built` with
 *      `ELECTRON_RUN_AS_NODE=1` set in the caller environment (and Xvfb / virtual
 *      Wayland fallback when headless) and physically verifies Electron starts up,
 *      executes the newly provisioned binary, loads the first real BrowserWindow
 *      (`did-finish-load` -> `[astra-smoke] FIRST_WINDOW_READY`), and exits cleanly with code 0.
 *
 * Usage:
 *   node scripts/test-clean-install-launch.ts [--skip-build]
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspectElectronBinary } from "./ensure-electron.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Clean-install verification failed: ${message}`);
  }
}

function commandOnPath(cmd: string): boolean {
  const probe = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(probe, [cmd], { stdio: "ignore", windowsHide: true });
  return res.status === 0;
}

function runNodeSync(
  scriptPath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 180_000,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function stageCleanInstallWorkspace(stagedRoot: string): void {
  const srcNodeModules = join(REPO_ROOT, "node_modules");
  const dstNodeModules = join(stagedRoot, "node_modules");
  mkdirSync(dstNodeModules, { recursive: true });

  // Symlink all dependencies except `electron`, which is copied cleanly without dist/ or path.txt.
  for (const entry of readdirSync(srcNodeModules)) {
    if (entry === "electron") continue;
    const src = join(srcNodeModules, entry);
    const dst = join(dstNodeModules, entry);
    symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
  }

  const srcElectron = join(srcNodeModules, "electron");
  const dstElectron = join(dstNodeModules, "electron");
  assert(existsSync(srcElectron), `Missing ${srcElectron}. Run "npm ci" first.`);
  cpSync(srcElectron, dstElectron, {
    recursive: true,
    filter: (sourcePath) => {
      const rel = sourcePath.slice(srcElectron.length).replaceAll("\\", "/");
      if (rel === "/dist" || rel.startsWith("/dist/")) return false;
      if (rel === "/path.txt") return false;
      return true;
    },
  });

  // Link built app & runtime assets into the staged workspace.
  for (const dirName of ["out", "assets", "plugins"]) {
    const src = join(REPO_ROOT, dirName);
    if (existsSync(src)) {
      symlinkSync(src, join(stagedRoot, dirName), process.platform === "win32" ? "junction" : "dir");
    }
  }
  for (const fileName of ["package.json", ".npmrc", "electron.vite.config.ts"]) {
    const src = join(REPO_ROOT, fileName);
    if (existsSync(src)) {
      cpSync(src, join(stagedRoot, fileName));
    }
  }
}

async function runFirstWindowLaunch(
  stagedRoot: string,
  isolatedDir: string,
  expectedBinaryPath: string,
): Promise<{
  code: number | null;
  marker: Record<string, unknown>;
  stdout: string;
  stderr: string;
}> {
  const homeDir = join(isolatedDir, "home");
  const dataRoot = join(isolatedDir, "data");
  const workspaceRoot = join(isolatedDir, "workspace");
  const xdgConfig = join(homeDir, ".config");
  const xdgData = join(homeDir, ".local", "share");
  const xdgCache = join(homeDir, ".cache");
  for (const dir of [homeDir, dataRoot, workspaceRoot, xdgConfig, xdgData, xdgCache]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const socketPath =
    process.platform === "win32"
      ? undefined
      : join(isolatedDir, "daemon.sock");

  const launchEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // Intentionally set ELECTRON_RUN_AS_NODE=1 to prove scripts/start-desktop.ts strips it.
    ELECTRON_RUN_AS_NODE: "1",
    npm_config_ignore_scripts: "true",
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    ASTRA_NAVI_DATA_DIR: dataRoot,
    ASTRA_NAVI_WORKSPACE_DIR: workspaceRoot,
    ...(socketPath ? { ASTRA_NAVI_DAEMON_SOCKET: socketPath } : {}),
    // Dedicated throwaway passphrase so the isolated clean-room run unlocks without touching the real keyring.
    ASTRA_NAVI_PASSPHRASE: "clean-install-smoke-test-passphrase-2026",
    ASTRA_NAVI_SMOKE_FIRST_WINDOW: "1",
    AI_CHAN_NO_VIRTUAL_INPUT: "1",
  };

  const startScript = join(REPO_ROOT, "scripts", "start-desktop.ts");
  const baseArgs = [startScript, "--built", "--app-root", stagedRoot, "--"];
  const electronFlags: string[] = [];
  if (process.platform === "linux") {
    electronFlags.push("--no-sandbox");
  }

  let command = process.execPath;
  let args = [...baseArgs, ...electronFlags];

  if (
    process.platform === "linux" &&
    !process.env["DISPLAY"] &&
    !process.env["WAYLAND_DISPLAY"]
  ) {
    if (commandOnPath("xvfb-run")) {
      command = "xvfb-run";
      args = ["-a", process.execPath, ...baseArgs, ...electronFlags];
    } else if (commandOnPath("kwin_wayland") && commandOnPath("dbus-run-session")) {
      command = "bash";
      args = [join(REPO_ROOT, "scripts", "test-desktop.sh"), process.execPath, ...baseArgs, ...electronFlags];
    }
  }

  return await new Promise((resolveRun, rejectRun) => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    let marker: Record<string, unknown> | null = null;
    let settled = false;

    const child = spawn(command, args, {
      cwd: stagedRoot,
      env: launchEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectRun(
        new Error(
          [
            "Timed out waiting for Electron first BrowserWindow ready marker (45s).",
            `STDOUT:\n${stdoutChunks.join("")}`,
            `STDERR:\n${stderrChunks.join("")}`,
          ].join("\n"),
        ),
      );
    }, 45_000);

    const parseChunk = (chunk: string): void => {
      for (const line of chunk.split(/\r?\n/)) {
        const idx = line.indexOf("[astra-smoke] FIRST_WINDOW_READY ");
        if (idx !== -1) {
          const payloadText = line.slice(idx + "[astra-smoke] FIRST_WINDOW_READY ".length).trim();
          try {
            marker = JSON.parse(payloadText) as Record<string, unknown>;
          } catch {
            // keep scanning
          }
        }
      }
    };

    child.stdout.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stdoutChunks.push(text);
      parseChunk(text);
    });
    child.stderr.on("data", (buf: Buffer) => {
      const text = buf.toString("utf8");
      stderrChunks.push(text);
      parseChunk(text);
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectRun(err);
    });

    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = stdoutChunks.join("");
      const stderr = stderrChunks.join("");
      if (!marker) {
        rejectRun(
          new Error(
            [
              `Electron exited with code ${String(code)} without emitting [astra-smoke] FIRST_WINDOW_READY.`,
              `Expected binary: ${expectedBinaryPath}`,
              `STDOUT:\n${stdout}`,
              `STDERR:\n${stderr}`,
            ].join("\n"),
          ),
        );
        return;
      }
      resolveRun({ code, marker, stdout, stderr });
    });
  });
}

async function main(): Promise<void> {
  const skipBuild = process.argv.includes("--skip-build");
  const t0 = Date.now();

  // 1. Assert .npmrc invariant & package.json launcher configuration.
  const npmrc = readFileSync(join(REPO_ROOT, ".npmrc"), "utf8");
  assert(/^\s*ignore-scripts\s*=\s*true\s*$/m.test(npmrc), ".npmrc must keep ignore-scripts=true");

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert(
    pkg.scripts["start"] === "node scripts/start-desktop.ts",
    `package.json "start" must use scripts/start-desktop.ts (got ${JSON.stringify(pkg.scripts["start"])})`,
  );
  assert(!pkg.scripts["start"].includes("env -u"), 'package.json "start" must not use Unix-only env -u');
  assert(
    pkg.scripts["setup:electron"] === "node scripts/ensure-electron.ts",
    'package.json must define "setup:electron"',
  );
  console.log("[clean-install] 1/5 Verified .npmrc (ignore-scripts=true) and cross-platform package.json scripts.");

  // Ensure built out/ bundle exists before staging.
  const builtMain = join(REPO_ROOT, "out", "main", "index.js");
  if (!skipBuild || !existsSync(builtMain)) {
    const evBin = join(REPO_ROOT, "node_modules", "electron-vite", "bin", "electron-vite.js");
    assert(existsSync(evBin), `Missing ${evBin}. Run "npm ci" first.`);
    console.log("[clean-install] Building app bundle via electron-vite build...");
    const built = runNodeSync(evBin, ["build"], process.env, REPO_ROOT);
    assert(
      built.status === 0 && existsSync(builtMain),
      `electron-vite build failed (code=${String(built.status)}):\n${built.stderr || built.stdout}`,
    );
  }

  // 2. Stage clean node_modules/electron (no path.txt, no dist/) simulating ignore-scripts=true.
  const tmpRoot = await mkdtemp(join(tmpdir(), "astranavi-clean-install-"));
  const stagedRoot = join(tmpRoot, "app");
  const isolatedRunDir = join(tmpRoot, "run");
  mkdirSync(stagedRoot, { recursive: true });
  mkdirSync(isolatedRunDir, { recursive: true });

  try {
    stageCleanInstallWorkspace(stagedRoot);
    const stagedElectron = join(stagedRoot, "node_modules", "electron");
    assert(!existsSync(join(stagedElectron, "path.txt")), "Staged electron dir must not contain path.txt");
    assert(!existsSync(join(stagedElectron, "dist")), "Staged electron dir must not contain dist/");
    console.log(`[clean-install] 2/5 Staged clean ignore-scripts=true workspace at ${stagedRoot}.`);

    // 3. Verify pre-provisioning checks detect the missing binary and fail cleanly.
    const ensureScript = join(REPO_ROOT, "scripts", "ensure-electron.ts");
    const startScript = join(REPO_ROOT, "scripts", "start-desktop.ts");

    const preCheck = runNodeSync(
      ensureScript,
      ["--check", "--app-root", stagedRoot],
      { ...process.env, npm_config_ignore_scripts: "true", ELECTRON_RUN_AS_NODE: "1" },
      stagedRoot,
    );
    assert(
      preCheck.status !== 0,
      `ensure-electron --check must fail before provisioning (got exit ${String(preCheck.status)})`,
    );

    const rawLaunch = runNodeSync(
      startScript,
      ["--built", "--no-ensure", "--app-root", stagedRoot],
      { ...process.env, npm_config_ignore_scripts: "true", ELECTRON_RUN_AS_NODE: "1" },
      stagedRoot,
    );
    assert(
      rawLaunch.status !== 0,
      `Raw launch without provisioning must fail (got exit ${String(rawLaunch.status)})`,
    );
    console.log("[clean-install] 3/5 Confirmed missing Electron binary is caught before provisioning.");

    // 4. Provision Electron explicitly under ignore-scripts=true + ELECTRON_RUN_AS_NODE=1.
    const provision = runNodeSync(
      ensureScript,
      ["--app-root", stagedRoot],
      { ...process.env, npm_config_ignore_scripts: "true", ELECTRON_RUN_AS_NODE: "1" },
      stagedRoot,
    );
    assert(
      provision.status === 0,
      `ensure-electron provisioning failed (code=${String(provision.status)}):\n${provision.stderr || provision.stdout}`,
    );

    const afterStatus = inspectElectronBinary({ appRoot: stagedRoot });
    assert(
      afterStatus.installed && afterStatus.executable,
      `Expected provisioned executable at ${afterStatus.binaryPath}: ${afterStatus.reason ?? "unknown"}`,
    );
    const postCheck = runNodeSync(
      ensureScript,
      ["--check", "--app-root", stagedRoot],
      { ...process.env, npm_config_ignore_scripts: "true" },
      stagedRoot,
    );
    assert(postCheck.status === 0, "ensure-electron --check must succeed after provisioning");
    console.log(
      `[clean-install] 4/5 Provisioned real Electron v${afterStatus.installedVersion ?? "unknown"} at ${afterStatus.binaryPath}.`,
    );

    // 5. Launch built app via scripts/start-desktop.ts and prove first BrowserWindow loads cleanly.
    const launch = await runFirstWindowLaunch(stagedRoot, isolatedRunDir, afterStatus.binaryPath);
    assert(
      launch.code === 0,
      `Expected clean Electron exit code 0 (got ${String(launch.code)})\nSTDERR:\n${launch.stderr}`,
    );
    assert(
      typeof launch.marker["url"] === "string" && launch.marker["url"].includes("index.html"),
      `Expected first window URL to load index.html (got ${JSON.stringify(launch.marker)})`,
    );
    assert(
      typeof launch.marker["electronVersion"] === "string" && launch.marker["electronVersion"].length > 0,
      `Expected real Electron runtime version in marker (got ${JSON.stringify(launch.marker)})`,
    );
    assert(
      typeof launch.marker["execPath"] === "string" &&
        resolve(launch.marker["execPath"]) === resolve(afterStatus.binaryPath),
      `Expected launched Electron execPath ${resolve(String(launch.marker["execPath"]))} to equal provisioned binary ${resolve(afterStatus.binaryPath)}`,
    );

    const elapsedMs = Date.now() - t0;
    console.log(
      `[clean-install] 5/5 PASS — First BrowserWindow reached did-finish-load and exited 0 in ${elapsedMs}ms:`,
      JSON.stringify(launch.marker),
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main();
