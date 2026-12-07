#!/usr/bin/env node
/**
 * Explicit cross-platform Electron binary provisioner for Astra Navi Desktop.
 *
 * `.npmrc` keeps `ignore-scripts=true` for supply-chain safety and `sharp`
 * compatibility, which intentionally skips `node_modules/electron/install.js`
 * during `npm install` / `npm ci`. This script checks whether the platform
 * Electron executable actually exists under `node_modules/electron` and runs
 * `node_modules/electron/install.js` explicitly when missing (or with `--force`).
 *
 * Usage:
 *   node scripts/ensure-electron.ts [--check] [--force] [--no-cache] [--json] [--quiet]
 *   node scripts/ensure-electron.ts --app-root <dir>
 *   node scripts/ensure-electron.ts --electron-dir <dir>
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ElectronBinaryStatus {
  installed: boolean;
  executable: boolean;
  electronPkgDir: string;
  installScriptPath: string;
  pathTxtPath: string;
  pathTxtValue: string | null;
  expectedRelativePath: string;
  binaryPath: string;
  expectedVersion: string | null;
  installedVersion: string | null;
  overrideDistPath: string | null;
  reason?: string;
}

export interface InspectElectronOptions {
  appRoot?: string;
  electronPkgDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export interface InstallRunnerResult {
  status: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}

export type ElectronInstallRunner = (
  installScriptPath: string,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    nodeExecPath: string;
    quiet: boolean;
  },
) => InstallRunnerResult;

export interface EnsureElectronOptions extends InspectElectronOptions {
  checkOnly?: boolean;
  force?: boolean;
  noCache?: boolean;
  quiet?: boolean;
  nodeExecPath?: string;
  runInstall?: ElectronInstallRunner;
}

export interface EnsureElectronResult {
  ok: boolean;
  provisioned: boolean;
  status: ElectronBinaryStatus;
  message: string;
}

const DEFAULT_APP_ROOT = resolve(import.meta.dirname, "..");

/**
 * Maps a Node.js platform identifier to Electron's relative executable path
 * inside `node_modules/electron/dist` (matching `node_modules/electron/install.js`).
 */
export function expectedElectronRelativePath(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "Electron.app/Contents/MacOS/Electron";
    case "win32":
      return "electron.exe";
    case "linux":
    case "freebsd":
    case "openbsd":
      return "electron";
    default:
      throw new Error(`Electron builds are not available on platform "${platform}".`);
  }
}

export function resolveElectronPackageDir(appRoot: string = DEFAULT_APP_ROOT): string {
  return join(resolve(appRoot), "node_modules", "electron");
}

function readTrimmedFile(filePath: string): string | null {
  try {
    const raw = readFileSync(filePath, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function readElectronPackageVersion(electronPkgDir: string): string | null {
  try {
    const raw = readFileSync(join(electronPkgDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
}

function isPathInside(baseDir: string, candidate: string): boolean {
  const rel = relative(resolve(baseDir), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isFileExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") {
      accessSync(filePath, fsConstants.F_OK);
      return true;
    }
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  if (typeof env[targetKey] === "string") return env[targetKey];
  const upper = targetKey.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

/**
 * Removes `ELECTRON_RUN_AS_NODE` (case-insensitively for Windows) and optionally
 * sets `force_no_cache=true` for `node_modules/electron/install.js`.
 */
export function buildElectronInstallEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { noCache?: boolean } = {},
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") continue;
    next[key] = value;
  }
  if (options.noCache) {
    next["force_no_cache"] = "true";
  }
  return next;
}

/**
 * Inspects `node_modules/electron` to determine whether the platform Electron
 * executable is actually present, version-aligned, and executable.
 */
export function inspectElectronBinary(options: InspectElectronOptions = {}): ElectronBinaryStatus {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const electronPkgDir = options.electronPkgDir
    ? resolve(options.electronPkgDir)
    : resolveElectronPackageDir(options.appRoot ?? DEFAULT_APP_ROOT);
  const installScriptPath = join(electronPkgDir, "install.js");
  const pathTxtPath = join(electronPkgDir, "path.txt");
  const expectedRelativePath = expectedElectronRelativePath(platform);
  const expectedVersion = readElectronPackageVersion(electronPkgDir);
  const rawOverride = getEnvCaseInsensitive(env, "ELECTRON_OVERRIDE_DIST_PATH")?.trim() || null;
  const distDir = rawOverride ? resolve(rawOverride) : join(electronPkgDir, "dist");
  const pathTxtValue = readTrimmedFile(pathTxtPath);
  const installedVersionRaw = readTrimmedFile(join(distDir, "version"));
  const installedVersion = installedVersionRaw ? installedVersionRaw.replace(/^v/, "") : null;

  const fallbackBinaryPath = join(distDir, expectedRelativePath);

  if (!existsSync(electronPkgDir) || !existsSync(installScriptPath)) {
    return {
      installed: false,
      executable: false,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue,
      expectedRelativePath,
      binaryPath: fallbackBinaryPath,
      expectedVersion,
      installedVersion,
      overrideDistPath: rawOverride,
      reason: `Electron package is missing at ${electronPkgDir}. Run "npm install" first.`,
    };
  }

  if (rawOverride) {
    const rel = pathTxtValue ?? expectedRelativePath;
    const overrideCandidate = resolve(distDir, rel);
    if (!isPathInside(distDir, overrideCandidate)) {
      return {
        installed: false,
        executable: false,
        electronPkgDir,
        installScriptPath,
        pathTxtPath,
        pathTxtValue,
        expectedRelativePath,
        binaryPath: fallbackBinaryPath,
        expectedVersion,
        installedVersion,
        overrideDistPath: rawOverride,
        reason: `Unsafe Electron path.txt entry "${rel}" escapes ${distDir}.`,
      };
    }
    const executable = isFileExecutable(overrideCandidate, platform);
    return {
      installed: executable,
      executable,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue,
      expectedRelativePath,
      binaryPath: overrideCandidate,
      expectedVersion,
      installedVersion,
      overrideDistPath: rawOverride,
      ...(executable
        ? {}
        : {
            reason: `Electron executable missing or not executable under ELECTRON_OVERRIDE_DIST_PATH (${overrideCandidate}).`,
          }),
    };
  }

  if (!pathTxtValue) {
    return {
      installed: false,
      executable: false,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue: null,
      expectedRelativePath,
      binaryPath: fallbackBinaryPath,
      expectedVersion,
      installedVersion,
      overrideDistPath: null,
      reason: `Missing ${pathTxtPath} (expected because .npmrc sets ignore-scripts=true). Run "npm run setup:electron".`,
    };
  }

  const candidatePath = resolve(distDir, pathTxtValue);
  if (!isPathInside(distDir, candidatePath)) {
    return {
      installed: false,
      executable: false,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue,
      expectedRelativePath,
      binaryPath: fallbackBinaryPath,
      expectedVersion,
      installedVersion,
      overrideDistPath: null,
      reason: `Refused unsafe path.txt entry "${pathTxtValue}" escaping ${distDir}.`,
    };
  }

  if (pathTxtValue.replaceAll("\\", "/") !== expectedRelativePath) {
    return {
      installed: false,
      executable: false,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue,
      expectedRelativePath,
      binaryPath: candidatePath,
      expectedVersion,
      installedVersion,
      overrideDistPath: null,
      reason: `Electron path.txt points to "${pathTxtValue}" instead of "${expectedRelativePath}" for ${platform}.`,
    };
  }

  if (expectedVersion && installedVersion && installedVersion !== expectedVersion) {
    return {
      installed: false,
      executable: false,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue,
      expectedRelativePath,
      binaryPath: candidatePath,
      expectedVersion,
      installedVersion,
      overrideDistPath: null,
      reason: `Electron binary version mismatch: dist has v${installedVersion}, package.json expects v${expectedVersion}.`,
    };
  }

  if (!existsSync(candidatePath)) {
    return {
      installed: false,
      executable: false,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue,
      expectedRelativePath,
      binaryPath: candidatePath,
      expectedVersion,
      installedVersion,
      overrideDistPath: null,
      reason: `Electron executable missing at ${candidatePath}. Run "npm run setup:electron".`,
    };
  }

  const executable = isFileExecutable(candidatePath, platform);
  if (!executable) {
    return {
      installed: false,
      executable: false,
      electronPkgDir,
      installScriptPath,
      pathTxtPath,
      pathTxtValue,
      expectedRelativePath,
      binaryPath: candidatePath,
      expectedVersion,
      installedVersion,
      overrideDistPath: null,
      reason: `Electron binary at ${candidatePath} is not an executable file.`,
    };
  }

  return {
    installed: true,
    executable: true,
    electronPkgDir,
    installScriptPath,
    pathTxtPath,
    pathTxtValue,
    expectedRelativePath,
    binaryPath: candidatePath,
    expectedVersion,
    installedVersion,
    overrideDistPath: null,
  };
}

function defaultRunInstall(
  installScriptPath: string,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    nodeExecPath: string;
    quiet: boolean;
  },
): InstallRunnerResult {
  const res = spawnSync(options.nodeExecPath, [installScriptPath], {
    cwd: options.cwd,
    env: options.env,
    stdio: options.quiet ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: typeof res.stdout === "string" ? res.stdout : undefined,
    stderr: typeof res.stderr === "string" ? res.stderr : undefined,
    error: res.error,
  };
}

function clearElectronMarkersForForce(electronPkgDir: string): void {
  const targets = [join(electronPkgDir, "path.txt"), join(electronPkgDir, "dist", "version")];
  for (const target of targets) {
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink()) continue;
      rmSync(target, { force: true });
    } catch {
      // ignore if absent
    }
  }
}

/**
 * Ensures the Electron runtime binary is provisioned under `node_modules/electron`.
 * Never modifies `.npmrc` and works identically when `ignore-scripts=true` is active.
 */
export function ensureElectronBinary(options: EnsureElectronOptions = {}): EnsureElectronResult {
  const before = inspectElectronBinary(options);
  const force = options.force === true;
  const checkOnly = options.checkOnly === true;
  const quiet = options.quiet === true;

  if (before.installed && !force) {
    return {
      ok: true,
      provisioned: false,
      status: before,
      message: `Electron binary ready at ${before.binaryPath}${before.installedVersion ? ` (v${before.installedVersion})` : ""}.`,
    };
  }

  if (checkOnly) {
    return {
      ok: false,
      provisioned: false,
      status: before,
      message:
        before.reason ??
        `Electron binary is missing at ${before.binaryPath}. Run "npm run setup:electron".`,
    };
  }

  if (!existsSync(before.installScriptPath)) {
    return {
      ok: false,
      provisioned: false,
      status: before,
      message: `Cannot provision Electron: missing ${before.installScriptPath}. Run "npm install" first.`,
    };
  }

  if (before.overrideDistPath) {
    return {
      ok: false,
      provisioned: false,
      status: before,
      message:
        before.reason ??
        `ELECTRON_OVERRIDE_DIST_PATH is set to "${before.overrideDistPath}", but no Electron binary exists there.`,
    };
  }

  if (force) {
    clearElectronMarkersForForce(before.electronPkgDir);
  }

  const installEnv = buildElectronInstallEnv(options.env ?? process.env, {
    noCache: options.noCache === true,
  });
  const runner = options.runInstall ?? defaultRunInstall;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const runResult = runner(before.installScriptPath, {
    cwd: dirname(before.installScriptPath),
    env: installEnv,
    nodeExecPath,
    quiet,
  });

  if (runResult.error || runResult.status !== 0) {
    const detail = runResult.error
      ? runResult.error.message
      : (runResult.stderr?.trim() || runResult.stdout?.trim() || `exit code ${String(runResult.status)}`);
    return {
      ok: false,
      provisioned: false,
      status: inspectElectronBinary(options),
      message: [
        `Electron provisioning failed while running ${before.installScriptPath}: ${detail}`,
        "Hints: check network/proxy settings, set ELECTRON_MIRROR if behind a firewall, or point electron_config_cache to an offline cache containing the Electron zip.",
      ].join("\n"),
    };
  }

  const after = inspectElectronBinary(options);
  if (!after.installed || !after.executable) {
    return {
      ok: false,
      provisioned: false,
      status: after,
      message:
        after.reason ??
        `Electron install script exited 0, but executable verification failed at ${after.binaryPath}.`,
    };
  }

  return {
    ok: true,
    provisioned: true,
    status: after,
    message: `Provisioned Electron binary at ${after.binaryPath}${after.installedVersion ? ` (v${after.installedVersion})` : ""}.`,
  };
}

function parseCliArgs(argv: readonly string[]): {
  checkOnly: boolean;
  force: boolean;
  noCache: boolean;
  json: boolean;
  quiet: boolean;
  appRoot?: string;
  electronPkgDir?: string;
  help: boolean;
} {
  let checkOnly = false;
  let force = false;
  let noCache = false;
  let json = false;
  let quiet = false;
  let help = false;
  let appRoot: string | undefined;
  let electronPkgDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--check") checkOnly = true;
    else if (arg === "--force") force = true;
    else if (arg === "--no-cache") noCache = true;
    else if (arg === "--json") json = true;
    else if (arg === "--quiet" || arg === "-q") quiet = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--app-root" && argv[i + 1]) {
      appRoot = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--app-root=")) {
      appRoot = arg.slice("--app-root=".length);
    } else if (arg === "--electron-dir" && argv[i + 1]) {
      electronPkgDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--electron-dir=")) {
      electronPkgDir = arg.slice("--electron-dir=".length);
    }
  }

  return { checkOnly, force, noCache, json, quiet, appRoot, electronPkgDir, help };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(fileURLToPath(import.meta.url)) === resolve(entry);
}

if (isMainModule()) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      [
        "Usage: node scripts/ensure-electron.ts [options]",
        "",
        "Options:",
        "  --check                 Dry check only; exit 1 if Electron binary is missing",
        "  --force                 Re-run node_modules/electron/install.js even if installed",
        "  --no-cache              Pass force_no_cache=true to Electron installer",
        "  --app-root <dir>        Project root containing node_modules/electron",
        "  --electron-dir <dir>    Explicit path to node_modules/electron",
        "  --json                  Print structured JSON status",
        "  --quiet, -q             Suppress installer stdout/stderr unless failing",
      ].join("\n"),
    );
    process.exit(0);
  }

  const result = ensureElectronBinary({
    checkOnly: parsed.checkOnly,
    force: parsed.force,
    noCache: parsed.noCache,
    quiet: parsed.quiet || parsed.json,
    ...(parsed.appRoot ? { appRoot: parsed.appRoot } : {}),
    ...(parsed.electronPkgDir ? { electronPkgDir: parsed.electronPkgDir } : {}),
  });

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    if (!parsed.quiet) console.log(result.message);
  } else {
    console.error(result.message);
  }

  process.exit(result.ok ? 0 : 1);
}
