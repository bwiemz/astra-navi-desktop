#!/usr/bin/env node
/**
 * Cross-platform Electron launcher for Astra Navi Desktop.
 *
 * Replaces Unix-only `env -u ELECTRON_RUN_AS_NODE` in `package.json`:
 * 1. Strips `ELECTRON_RUN_AS_NODE` (case-insensitively on Windows) from child env.
 * 2. Explicitly provisions the Electron binary via `ensureElectronBinary()` if
 *    missing (since `.npmrc` enforces `ignore-scripts=true`).
 * 3. Launches `electron-vite preview` by default, or the resolved Electron binary
 *    directly against `appRoot` when `--built` or `--import-model` is passed.
 *
 * Usage:
 *   node scripts/start-desktop.ts [--built] [--import-model] [--build | --no-build]
 *                                 [--no-ensure] [--app-root <dir>] [-- <extra-args...>]
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureElectronBinary,
  inspectElectronBinary,
  type ElectronBinaryStatus,
} from "./ensure-electron.ts";

export type DesktopLaunchMode = "preview" | "built" | "import-model";

export interface DesktopLaunchSpec {
  mode: DesktopLaunchMode;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  buildFirst: boolean;
  electronViteBin: string;
}

export interface ResolveLaunchSpecOptions {
  appRoot?: string;
  mode: DesktopLaunchMode;
  extraArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  nodeExecPath?: string;
  electronBinaryPath?: string;
  buildFirst?: boolean;
}

export interface StartDesktopOptions {
  appRoot?: string;
  mode?: DesktopLaunchMode;
  extraArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  ensureElectron?: boolean;
  buildFirst?: boolean;
  nodeExecPath?: string;
  quiet?: boolean;
}

const DEFAULT_APP_ROOT = resolve(import.meta.dirname, "..");

/**
 * Returns a clean child process environment with `ELECTRON_RUN_AS_NODE` removed
 * (case-insensitively, so Windows `cmd`/PowerShell variants are stripped too).
 */
export function stripElectronRunAsNode(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") continue;
    next[key] = value;
  }
  return next;
}

export function resolveElectronViteBin(appRoot: string = DEFAULT_APP_ROOT): string {
  return join(resolve(appRoot), "node_modules", "electron-vite", "bin", "electron-vite.js");
}

/**
 * Builds the exact cross-platform spawn specification (command, args, cwd, env)
 * without any Unix-only `env -u` or `.cmd` shell wrappers.
 */
export function resolveDesktopLaunchSpec(options: ResolveLaunchSpecOptions): DesktopLaunchSpec {
  const appRoot = resolve(options.appRoot ?? DEFAULT_APP_ROOT);
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const electronViteBin = resolveElectronViteBin(appRoot);
  const env = stripElectronRunAsNode(options.env ?? process.env);
  const extraArgs = [...(options.extraArgs ?? [])];

  if (options.mode === "preview") {
    return {
      mode: "preview",
      command: nodeExecPath,
      args: [electronViteBin, "preview", ...extraArgs],
      cwd: appRoot,
      env,
      buildFirst: options.buildFirst === true,
      electronViteBin,
    };
  }

  const electronBin =
    options.electronBinaryPath ?? inspectElectronBinary({ appRoot, env }).binaryPath;

  if (options.mode === "import-model") {
    return {
      mode: "import-model",
      command: electronBin,
      args: [appRoot, "--import-model", ...extraArgs],
      cwd: appRoot,
      env,
      buildFirst: options.buildFirst ?? true,
      electronViteBin,
    };
  }

  return {
    mode: "built",
    command: electronBin,
    args: [appRoot, ...extraArgs],
    cwd: appRoot,
    env,
    buildFirst: options.buildFirst === true,
    electronViteBin,
  };
}

function runElectronViteBuild(spec: DesktopLaunchSpec, nodeExecPath: string): number {
  if (!existsSync(spec.electronViteBin)) {
    console.error(
      `Cannot build Astra Navi Desktop: missing ${spec.electronViteBin}. Run "npm install" first.`,
    );
    return 1;
  }
  const built = spawnSync(nodeExecPath, [spec.electronViteBin, "build"], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: "inherit",
    windowsHide: false,
  });
  if (built.error) {
    console.error(`Failed to run electron-vite build: ${built.error.message}`);
    return 1;
  }
  return built.status ?? 1;
}

export async function startDesktop(options: StartDesktopOptions = {}): Promise<number> {
  const appRoot = resolve(options.appRoot ?? DEFAULT_APP_ROOT);
  const mode: DesktopLaunchMode = options.mode ?? "preview";
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const env = stripElectronRunAsNode(options.env ?? process.env);
  const shouldEnsure = options.ensureElectron !== false;

  let status: ElectronBinaryStatus;
  if (shouldEnsure) {
    const ensured = ensureElectronBinary({
      appRoot,
      env,
      nodeExecPath,
      quiet: options.quiet === true,
    });
    if (!ensured.ok) {
      console.error(ensured.message);
      return 1;
    }
    status = ensured.status;
    if (ensured.provisioned && !options.quiet) {
      console.log(ensured.message);
    }
  } else {
    status = inspectElectronBinary({ appRoot, env });
    if (!status.installed || !status.executable) {
      console.error(
        status.reason ??
          `Electron binary is missing at ${status.binaryPath}. Run "npm run setup:electron".`,
      );
      return 1;
    }
  }

  const spec = resolveDesktopLaunchSpec({
    appRoot,
    mode,
    extraArgs: options.extraArgs,
    env,
    nodeExecPath,
    electronBinaryPath: status.binaryPath,
    buildFirst: options.buildFirst,
  });

  if (spec.buildFirst) {
    const buildCode = runElectronViteBuild(spec, nodeExecPath);
    if (buildCode !== 0) return buildCode;
  }

  if (spec.mode === "preview" && !existsSync(spec.electronViteBin)) {
    console.error(
      `Cannot launch preview: missing ${spec.electronViteBin}. Run "npm install" first.`,
    );
    return 1;
  }

  if (spec.mode !== "preview") {
    const builtMain = join(appRoot, "out", "main", "index.js");
    if (!existsSync(builtMain)) {
      console.error(
        `Built app entry missing at ${builtMain}. Run "npm run build" or pass --build first.`,
      );
      return 1;
    }
  }

  return await new Promise<number>((resolveExit) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: "inherit",
      windowsHide: false,
    });

    const forwardSignal = (sig: NodeJS.Signals): void => {
      if (!child.killed) {
        try {
          child.kill(sig);
        } catch {
          // ignore if child already exited
        }
      }
    };
    const onSigInt = (): void => forwardSignal("SIGINT");
    const onSigTerm = (): void => forwardSignal("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const cleanup = (): void => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    };

    child.once("error", (err) => {
      cleanup();
      console.error(`Failed to start desktop process (${spec.command}): ${err.message}`);
      resolveExit(1);
    });
    child.once("exit", (code, signal) => {
      cleanup();
      if (typeof code === "number") {
        resolveExit(code);
        return;
      }
      resolveExit(signal ? 128 : 1);
    });
  });
}

export function parseStartDesktopArgs(argv: readonly string[]): {
  mode: DesktopLaunchMode;
  appRoot?: string;
  ensureElectron: boolean;
  buildFirst?: boolean;
  quiet: boolean;
  help: boolean;
  extraArgs: string[];
} {
  let mode: DesktopLaunchMode = "preview";
  let appRoot: string | undefined;
  let ensureElectron = true;
  let buildFirst: boolean | undefined;
  let quiet = false;
  let help = false;
  const extraArgs: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--built") {
      mode = "built";
    } else if (arg === "--import-model") {
      mode = "import-model";
    } else if (arg === "--build") {
      buildFirst = true;
    } else if (arg === "--no-build") {
      buildFirst = false;
    } else if (arg === "--no-ensure") {
      ensureElectron = false;
    } else if (arg === "--quiet" || arg === "-q") {
      quiet = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--app-root" && argv[i + 1]) {
      appRoot = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--app-root=")) {
      appRoot = arg.slice("--app-root=".length);
    } else {
      extraArgs.push(arg);
    }
  }

  return { mode, appRoot, ensureElectron, buildFirst, quiet, help, extraArgs };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(fileURLToPath(import.meta.url)) === resolve(entry);
}

if (isMainModule()) {
  const parsed = parseStartDesktopArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      [
        "Usage: node scripts/start-desktop.ts [options] [-- <args>]",
        "",
        "Options:",
        "  --built             Launch the built out/ app directly with Electron",
        "  --import-model      Build and launch Electron in --import-model mode",
        "  --build             Run electron-vite build before launching",
        "  --no-build          Skip electron-vite build (e.g. with --import-model)",
        "  --no-ensure         Fail instead of auto-provisioning a missing Electron binary",
        "  --app-root <dir>    Project root directory",
        "  --quiet, -q         Suppress provisioning status log",
      ].join("\n"),
    );
    process.exit(0);
  }

  const exitCode = await startDesktop({
    mode: parsed.mode,
    ensureElectron: parsed.ensureElectron,
    buildFirst: parsed.buildFirst,
    quiet: parsed.quiet,
    extraArgs: parsed.extraArgs,
    ...(parsed.appRoot ? { appRoot: parsed.appRoot } : {}),
  });
  process.exit(exitCode);
}
