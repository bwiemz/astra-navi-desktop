import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir, rm, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { promisify } from "node:util";
import { writeFileDurably } from "../core/durableFile.ts";
import { moveFileWithoutOverwriting } from "../core/exportFiles.ts";
import { openNoFollow } from "../core/noFollowOpen.ts";
import { dataDir as defaultDataDir } from "../core/paths.ts";
import { windowsSystemProgram } from "../core/windowsPrograms.ts";

const execFileAsync = promisify(execFile);

export type ServiceUnitPlatform = "linux" | "darwin" | "win32";
export type ServiceLaunchMode = "packaged" | "compiled" | "dev";

/**
 * Compiled daemon entry paths probed in priority order under `appRoot` before
 * falling back to dev-mode `src/cli/index.ts`. Packaged builds NEVER fall back to `.ts`.
 */
export const COMPILED_DAEMON_ENTRY_PARTS: readonly (readonly string[])[] = [
  ["out", "daemon", "entry.cjs"],
  ["out", "daemon", "entry.js"],
  ["out", "cli", "index.cjs"],
  ["out", "cli", "index.js"],
];

const PLAIN_NODE_BASENAME_RE = /^(?:node(?:js)?(?:\d+(?:\.\d+)*)?)(?:\.exe)?$/i;
const ELECTRON_BINARY_HINT_RE =
  /(?:^|[\\/])(?:electron(?:\.exe)?|astra[\s-]?navi(?:[\s-]?desktop)?(?:\.exe)?)$|\.appimage$|\.app[\\/]contents[\\/]macos[\\/]/i;

/**
 * Returns true when `execPath` points to an Electron or packaged Astra Navi binary
 * that MUST be launched with `ELECTRON_RUN_AS_NODE=1` to run the headless daemon.
 */
export function isElectronExecutable(execPath: string): boolean {
  const trimmed = execPath.trim();
  if (!trimmed) return false;
  const base = trimmed.split(/[\\/]/).at(-1) ?? "";
  if (PLAIN_NODE_BASENAME_RE.test(base)) return false;
  return ELECTRON_BINARY_HINT_RE.test(trimmed);
}

export interface ResolvedServiceLaunch {
  mode: ServiceLaunchMode;
  execPath: string;
  entryPath: string;
  useElectronRunAsNode: boolean;
  args: readonly string[];
}

export interface ServiceUnitOptions {
  platform?: NodeJS.Platform;
  nodePath?: string;
  cliPath?: string;
  /** Application root probed for compiled `out/daemon/entry.cjs` / `out/cli/index.js`. */
  appRoot?: string;
  /**
   * True for packaged Electron builds. Refuses raw `.ts` source entries, emits a compiled
   * entry (`out/daemon/entry.cjs` or `out/cli/index.js`), and enforces `ELECTRON_RUN_AS_NODE=1`.
   */
  packaged?: boolean;
  /**
   * Explicitly toggle `ELECTRON_RUN_AS_NODE=1`. Auto-enabled whenever `packaged` is true
   * or `nodePath` is an Electron executable; refusing it on an Electron binary throws.
   */
  useElectronRunAsNode?: boolean;
  /** Optional file existence checker for deterministic unit tests (defaults to `existsSync`). */
  fileExists?: (path: string) => boolean;
  dataDir?: string;
  homeDir?: string;
  targetPathOverride?: string;
  /** Where `SystemRoot` is read from on Windows (for its own schtasks); by default this process's. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Windows' own schtasks.exe by full path, never one looked up on PATH; or, when it cannot be
 * named (see windowsPrograms.ts), why the task was not made or removed.
 */
function windowsSchtasks(env: NodeJS.ProcessEnv): { program: string } | { problem: string } {
  try {
    return { program: windowsSystemProgram("schtasks.exe", env) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

export interface GeneratedServiceUnit {
  platform: ServiceUnitPlatform;
  unitName: string;
  targetPath: string;
  content: string;
  installInstructions: string[];
  launch: ResolvedServiceLaunch;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function quoteSystemdArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:-]+$/.test(arg)) return arg;
  return `"${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function normalizeServicePlatform(platform: NodeJS.Platform = process.platform): ServiceUnitPlatform {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  return "linux";
}

/**
 * What tells the files of a service for one data folder from those of another, when the
 * service is given a data folder of its own: a short digest of that folder's path. Those
 * files are readable (what the daemon printed, the paths of the program), so they are kept
 * beside the service's other files and never under the data folder, where all is sealed.
 */
function dataDirTag(dataDir: string | undefined): string {
  if (!dataDir) return "";
  return `-${createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 12)}`;
}

/** Where a macOS service keeps what the daemon prints: never under the data folder. */
function macLogsDir(homeDir: string, dataDir: string | undefined): string {
  return join(homeDir, "Library", "Logs", `AstraNavi${dataDirTag(dataDir)}`);
}

export function resolveDefaultServiceUnitPath(
  platform: ServiceUnitPlatform,
  homeDir = homedir(),
  dataDir?: string,
): string {
  if (platform === "darwin") {
    return join(homeDir, "Library", "LaunchAgents", "app.astranavi.daemon.plist");
  }
  if (platform === "win32") {
    return join(
      homeDir,
      "AppData",
      "Local",
      "astra-navi",
      `astranavi-daemon${dataDirTag(dataDir)}.xml`,
    );
  }
  return join(homeDir, ".config", "systemd", "user", "astranavi-daemon.service");
}

/**
 * A path under the app's folder, written the way the unit's own system writes it: a Windows
 * unit's entry with `\`, a Linux or macOS unit's with `/`, whichever system makes the unit
 * (the bare `join` is this machine's, and on Windows wrote `\opt\...\entry.cjs` into a Linux
 * unit). A folder that is not a path of the unit's system at all is one of this machine's own,
 * and is joined as this machine joins its paths.
 */
function joinForAppRoot(
  platform: ServiceUnitPlatform,
  appRoot: string,
  parts: readonly string[],
): string {
  if (platform === "win32" && /^[A-Za-z]:[\\/]/.test(appRoot)) {
    return win32Path.join(appRoot, ...parts);
  }
  if (platform !== "win32" && appRoot.startsWith("/")) {
    return posixPath.join(appRoot, ...parts);
  }
  return join(appRoot, ...parts);
}

/**
 * Resolves executable, compiled daemon entry vs dev fallback, and `ELECTRON_RUN_AS_NODE=1`
 * policy so packaged service units never launch raw Electron GUI or raw `.ts` source files.
 */
export function resolveServiceLaunch(options: ServiceUnitOptions = {}): ResolvedServiceLaunch {
  const platform = normalizeServicePlatform(options.platform ?? process.platform);
  const fileExists = options.fileExists ?? existsSync;
  const appRoot = options.appRoot ?? resolve(dirname(import.meta.dirname), "..");
  const execPath = options.nodePath ?? process.execPath;

  const runningInElectron = Boolean(
    (process.versions as Record<string, string | undefined>)["electron"],
  );
  const asarDetected =
    /[\\/]app\.asar(?:[\\/]|$)/i.test(appRoot) ||
    /[\\/]app\.asar(?:[\\/]|$)/i.test(import.meta.dirname);
  const devSourceEntry = joinForAppRoot(platform, appRoot, ["src", "cli", "index.ts"]);

  const packaged =
    options.packaged !== undefined
      ? options.packaged
      : asarDetected ||
        (runningInElectron && options.nodePath === undefined && !fileExists(devSourceEntry));

  const execIsElectron =
    isElectronExecutable(execPath) || (options.nodePath === undefined && runningInElectron);

  let useElectronRunAsNode: boolean;
  if (options.useElectronRunAsNode === false) {
    if (execIsElectron) {
      throw new Error(
        `Refused generating daemon service unit for Electron binary "${execPath}" without ELECTRON_RUN_AS_NODE=1.`,
      );
    }
    if (packaged) {
      throw new Error(
        "Refused disabling ELECTRON_RUN_AS_NODE=1 for a packaged Astra Navi daemon service unit.",
      );
    }
    useElectronRunAsNode = false;
  } else if (options.useElectronRunAsNode === true) {
    useElectronRunAsNode = true;
  } else {
    useElectronRunAsNode = packaged || execIsElectron;
  }

  let entryPath: string;
  let mode: ServiceLaunchMode;
  if (options.cliPath !== undefined) {
    if (packaged && /\.m?ts$/i.test(options.cliPath)) {
      throw new Error(
        `Refused raw TypeScript source entry "${options.cliPath}" in a packaged service unit; use compiled out/daemon/entry.cjs or out/cli/index.js.`,
      );
    }
    entryPath = options.cliPath;
    mode = packaged ? "packaged" : /\.m?ts$/i.test(options.cliPath) ? "dev" : "compiled";
  } else {
    let foundCompiled: string | null = null;
    for (const parts of COMPILED_DAEMON_ENTRY_PARTS) {
      const candidate = joinForAppRoot(platform, appRoot, parts);
      if (fileExists(candidate)) {
        foundCompiled = candidate;
        break;
      }
    }
    if (foundCompiled !== null) {
      entryPath = foundCompiled;
      mode = packaged ? "packaged" : "compiled";
    } else if (packaged) {
      entryPath = joinForAppRoot(platform, appRoot, ["out", "daemon", "entry.cjs"]);
      mode = "packaged";
    } else {
      entryPath = devSourceEntry;
      mode = "dev";
    }
  }

  return {
    mode,
    execPath,
    entryPath,
    useElectronRunAsNode,
    args: ["daemon", "start", "--foreground"],
  };
}

function windowsPowerShellForTask(env: NodeJS.ProcessEnv | undefined): string {
  if (env) {
    try {
      return windowsSystemProgram("powershell.exe", env);
    } catch {
      // Fall back to %SystemRoot% expansion resolved by Windows Task Scheduler on the target host.
    }
  }
  return "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
}

export function generateServiceUnit(options: ServiceUnitOptions = {}): GeneratedServiceUnit {
  const platform = normalizeServicePlatform(options.platform ?? process.platform);
  const launch = resolveServiceLaunch(options);
  const nodePath = launch.execPath;
  const cliPath = launch.entryPath;
  const home = options.homeDir ?? homedir();
  const targetPath =
    options.targetPathOverride ?? resolveDefaultServiceUnitPath(platform, home, options.dataDir);

  if (platform === "darwin") {
    // What the daemon prints is readable, so it goes to the user's Logs folder even when
    // the service has a data folder of its own: never under the data folder.
    const logsDir = macLogsDir(home, options.dataDir);
    const envPairs: [string, string][] = [];
    if (launch.useElectronRunAsNode) {
      envPairs.push(["ELECTRON_RUN_AS_NODE", "1"]);
    }
    if (options.dataDir) {
      envPairs.push(["ASTRA_NAVI_DATA_DIR", options.dataDir]);
    }
    const envBlock =
      envPairs.length > 0
        ? [
            "    <key>EnvironmentVariables</key>",
            "    <dict>",
            ...envPairs.flatMap(([k, v]) => [
              `      <key>${escapeXml(k)}</key>`,
              `      <string>${escapeXml(v)}</string>`,
            ]),
            "    </dict>",
          ]
        : [];
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "  <dict>",
      "    <key>Label</key>",
      "    <string>app.astranavi.daemon</string>",
      "    <key>ProgramArguments</key>",
      "    <array>",
      `      <string>${escapeXml(nodePath)}</string>`,
      `      <string>${escapeXml(cliPath)}</string>`,
      ...launch.args.map((arg) => `      <string>${escapeXml(arg)}</string>`),
      "    </array>",
      ...envBlock,
      "    <key>RunAtLoad</key>",
      "    <true/>",
      "    <key>KeepAlive</key>",
      "    <true/>",
      "    <key>StandardOutPath</key>",
      `    <string>${escapeXml(join(logsDir, "daemon.stdout.log"))}</string>`,
      "    <key>StandardErrorPath</key>",
      `    <string>${escapeXml(join(logsDir, "daemon.stderr.log"))}</string>`,
      "  </dict>",
      "</plist>",
      "",
    ]
      .filter((line) => line.length > 0)
      .join("\n");

    return {
      platform,
      unitName: "app.astranavi.daemon",
      targetPath,
      content,
      installInstructions: [
        `launchctl bootstrap gui/$(id -u) ${targetPath}`,
        "launchctl kickstart -k gui/$(id -u)/app.astranavi.daemon",
      ],
      launch,
    };
  }

  if (platform === "win32") {
    let command: string;
    let args: string;
    if (launch.useElectronRunAsNode) {
      // Windows Task Scheduler <Exec> has no native EnvironmentVariables tag; invoke
      // Windows' own PowerShell (full path under %SystemRoot%) with Base64-encoded UTF-8
      // paths (immune to quotes, spaces, '&', and Unicode curly-quote delimiters).
      command = windowsPowerShellForTask(options.env);
      const execB64 = Buffer.from(nodePath, "utf8").toString("base64");
      const entryB64 = Buffer.from(cliPath, "utf8").toString("base64");
      const dataDirStmt = options.dataDir
        ? `$env:ASTRA_NAVI_DATA_DIR=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${Buffer.from(options.dataDir, "utf8").toString("base64")}')); `
        : "";
      const psCommand =
        `$env:ELECTRON_RUN_AS_NODE='1'; ${dataDirStmt}` +
        `$e=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${execB64}')); ` +
        `$s=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${entryB64}')); ` +
        `& $e $s ${launch.args.join(" ")}`;
      args = `-NoProfile -NonInteractive -WindowStyle Hidden -Command "${psCommand}"`;
    } else {
      command = nodePath;
      args = `"${cliPath.replaceAll('"', '\\"')}" ${launch.args.join(" ")}`;
    }
    const content = [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      "  <RegistrationInfo>",
      "    <Description>Astra Navi Unified Background Daemon</Description>",
      "  </RegistrationInfo>",
      "  <Triggers>",
      "    <LogonTrigger>",
      "      <Enabled>true</Enabled>",
      "    </LogonTrigger>",
      "  </Triggers>",
      "  <Principals>",
      '    <Principal id="Author">',
      "      <LogonType>InteractiveToken</LogonType>",
      "      <RunLevel>LeastPrivilege</RunLevel>",
      "    </Principal>",
      "  </Principals>",
      "  <Settings>",
      "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
      "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
      "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
      "    <RestartOnFailure>",
      "      <Interval>PT1M</Interval>",
      "      <Count>5</Count>",
      "    </RestartOnFailure>",
      "  </Settings>",
      '  <Actions Context="Author">',
      "    <Exec>",
      `      <Command>${escapeXml(command)}</Command>`,
      `      <Arguments>${escapeXml(args)}</Arguments>`,
      "    </Exec>",
      "  </Actions>",
      "</Task>",
      "",
    ].join("\n");

    return {
      platform,
      unitName: "AstraNaviDaemon",
      targetPath,
      content,
      installInstructions: [
        `schtasks.exe /Create /TN AstraNaviDaemon /XML "${targetPath}" /F`,
        "schtasks.exe /Run /TN AstraNaviDaemon",
      ],
      launch,
    };
  }

  // Linux systemd --user unit
  const execStart = `${quoteSystemdArg(nodePath)} ${quoteSystemdArg(cliPath)} ${launch.args.join(" ")}`;
  const envLines: string[] = [];
  if (launch.useElectronRunAsNode) {
    envLines.push('Environment="ELECTRON_RUN_AS_NODE=1"');
  }
  if (options.dataDir) {
    envLines.push(
      `Environment="ASTRA_NAVI_DATA_DIR=${options.dataDir.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
    );
  }
  const content = [
    "[Unit]",
    "Description=Astra Navi Unified Background Daemon",
    "After=graphical-session.target network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    ...envLines,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");

  return {
    platform,
    unitName: "astranavi-daemon.service",
    targetPath,
    content,
    installInstructions: [
      "systemctl --user daemon-reload",
      "systemctl --user enable --now astranavi-daemon.service",
    ],
    launch,
  };
}

/** The task file an older version wrote into a data folder of the service's own (Windows). */
const LEGACY_TASK_FILE = "astranavi-daemon.xml";
/** What an older macOS unit had the daemon print into `<data folder>/logs/`. */
const LEGACY_LOG_FILES = ["daemon.stdout.log", "daemon.stderr.log"] as const;

/** True only for this program's own task file: a plain file holding what it writes. */
async function isOwnTaskFile(file: string): Promise<boolean> {
  const listed = await lstat(file).catch(() => null);
  if (!listed?.isFile()) return false;
  const handle = await openNoFollow(file, fsConstants.O_RDONLY).catch(() => null);
  if (!handle) return false;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 64 * 1024) return false;
    const text = await handle.readFile("utf8");
    return (
      text.includes("<Description>Astra Navi Unified Background Daemon</Description>") &&
      text.includes("daemon start --foreground")
    );
  } finally {
    await handle.close();
  }
}

/**
 * Clears out of the data folder what an older version's service files left there, readable:
 * the Windows task file (removed: the service has its own copy beside its other files) and,
 * on macOS, what the daemon printed (moved beside the new logs, never over one there).
 * Anything it cannot tell is its own is left alone. Returns where each one went.
 */
async function clearLegacyServiceFiles(
  platform: ServiceUnitPlatform,
  homeDir: string,
  dataDir: string | undefined,
  keep?: string,
): Promise<string[]> {
  const folder = dataDir ?? defaultDataDir();
  const logs = join(folder, "logs");
  const cleared: string[] = [];
  try {
    const task = join(folder, LEGACY_TASK_FILE);
    // Never the one just installed (the data folder in use may be where the service keeps it).
    if ((keep === undefined || resolve(task) !== resolve(keep)) && (await isOwnTaskFile(task))) {
      await unlink(task);
      cleared.push(task);
    }
    if (platform === "darwin" && (await lstat(logs).catch(() => null))?.isDirectory()) {
      for (const name of LEGACY_LOG_FILES) {
        const log = join(logs, name);
        if (!(await lstat(log).catch(() => null))?.isFile()) continue;
        const wanted = join(macLogsDir(homeDir, dataDir), name);
        cleared.push(await moveFileWithoutOverwriting(log, wanted));
      }
      // Only once nothing else is in it.
      await rmdir(logs).catch(() => undefined);
    }
  } catch (error) {
    // The service itself is still installed or removed; the next time tries this again.
    console.warn(
      "[service] an older service file in the data folder could not be cleared:",
      error instanceof Error ? error.message : error,
    );
  }
  return cleared;
}

export async function installServiceUnit(
  options: ServiceUnitOptions & { runSystemCommands?: boolean } = {},
): Promise<
  GeneratedServiceUnit & {
    installed: boolean;
    systemCommandRan: boolean;
    /** Why the system's own command was not run, when it could not be. */
    systemCommandProblem?: string;
    legacyCleared: string[];
  }
> {
  const unit = generateServiceUnit(options);
  await mkdir(dirname(unit.targetPath), { recursive: true, mode: 0o755 });
  await writeFileDurably(unit.targetPath, unit.content, 0o644);
  const legacyCleared = await clearLegacyServiceFiles(
    unit.platform,
    options.homeDir ?? homedir(),
    options.dataDir,
    unit.targetPath,
  );

  let systemCommandRan = false;
  let systemCommandProblem: string | undefined;
  if (options.runSystemCommands) {
    if (unit.platform === "linux") {
      await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 5_000 }).catch(
        () => undefined,
      );
      systemCommandRan = true;
    } else if (unit.platform === "darwin") {
      const uid = process.getuid?.() ?? 501;
      await execFileAsync("launchctl", ["bootstrap", `gui/${uid}`, unit.targetPath], {
        timeout: 5_000,
      }).catch(() => undefined);
      systemCommandRan = true;
    } else if (unit.platform === "win32") {
      const schtasks = windowsSchtasks(options.env ?? process.env);
      if ("program" in schtasks) {
        await execFileAsync(
          schtasks.program,
          ["/Create", "/TN", unit.unitName, "/XML", unit.targetPath, "/F"],
          { timeout: 5_000 },
        ).catch(() => undefined);
        systemCommandRan = true;
      } else {
        systemCommandProblem = `The scheduled task was not made. ${schtasks.problem}`;
      }
    }
  }

  return {
    ...unit,
    installed: true,
    systemCommandRan,
    ...(systemCommandProblem !== undefined ? { systemCommandProblem } : {}),
    legacyCleared,
  };
}

export async function uninstallServiceUnit(
  options: ServiceUnitOptions & { runSystemCommands?: boolean } = {},
): Promise<{
  targetPath: string;
  removed: boolean;
  /** Why the system's own command was not run, when it could not be. */
  systemCommandProblem?: string;
  legacyCleared: string[];
}> {
  const platform = normalizeServicePlatform(options.platform ?? process.platform);
  const home = options.homeDir ?? homedir();
  const targetPath =
    options.targetPathOverride ?? resolveDefaultServiceUnitPath(platform, home, options.dataDir);

  let systemCommandProblem: string | undefined;
  if (options.runSystemCommands) {
    if (platform === "linux") {
      await execFileAsync("systemctl", ["--user", "disable", "--now", "astranavi-daemon.service"], {
        timeout: 5_000,
      }).catch(() => undefined);
    } else if (platform === "win32") {
      const schtasks = windowsSchtasks(options.env ?? process.env);
      if ("program" in schtasks) {
        await execFileAsync(schtasks.program, ["/Delete", "/TN", "AstraNaviDaemon", "/F"], {
          timeout: 5_000,
        }).catch(() => undefined);
      } else {
        systemCommandProblem = `The scheduled task was not removed. ${schtasks.problem}`;
      }
    }
  }

  await rm(targetPath, { force: true });
  const legacyCleared = await clearLegacyServiceFiles(platform, home, options.dataDir);
  return {
    targetPath,
    removed: true,
    ...(systemCommandProblem !== undefined ? { systemCommandProblem } : {}),
    legacyCleared,
  };
}
