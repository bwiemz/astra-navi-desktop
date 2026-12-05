import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ServiceUnitPlatform = "linux" | "darwin" | "win32";

export interface ServiceUnitOptions {
  platform?: NodeJS.Platform;
  nodePath?: string;
  cliPath?: string;
  dataDir?: string;
  homeDir?: string;
  targetPathOverride?: string;
}

export interface GeneratedServiceUnit {
  platform: ServiceUnitPlatform;
  unitName: string;
  targetPath: string;
  content: string;
  installInstructions: string[];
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

export function generateServiceUnit(options: ServiceUnitOptions = {}): GeneratedServiceUnit {
  const platform = normalizeServicePlatform(options.platform ?? process.platform);
  const nodePath = options.nodePath ?? process.execPath;
  const cliPath = options.cliPath ?? resolve(dirname(import.meta.dirname), "cli", "index.ts");
  const home = options.homeDir ?? homedir();
  const targetPath =
    options.targetPathOverride ?? resolveDefaultServiceUnitPath(platform, home, options.dataDir);

  if (platform === "darwin") {
    // What the daemon prints is readable, so it goes to the user's Logs folder even when
    // the service has a data folder of its own: never under the data folder.
    const logsDir = join(home, "Library", "Logs", `AstraNavi${dataDirTag(options.dataDir)}`);
    const envEntries = options.dataDir
      ? `    <key>EnvironmentVariables</key>\n    <dict>\n      <key>ASTRA_NAVI_DATA_DIR</key>\n      <string>${escapeXml(options.dataDir)}</string>\n    </dict>\n`
      : "";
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
      "      <string>daemon</string>",
      "      <string>start</string>",
      "      <string>--foreground</string>",
      "    </array>",
      envEntries.trimEnd(),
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
    };
  }

  if (platform === "win32") {
    const args = `"${cliPath.replaceAll('"', '\\"')}" daemon start --foreground`;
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
      "  <Actions Context=\"Author\">",
      "    <Exec>",
      `      <Command>${escapeXml(nodePath)}</Command>`,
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
    };
  }

  // Linux systemd --user unit
  const execStart = `${quoteSystemdArg(nodePath)} ${quoteSystemdArg(cliPath)} daemon start --foreground`;
  const envLine = options.dataDir
    ? `Environment="ASTRA_NAVI_DATA_DIR=${options.dataDir.replaceAll('"', '\\"')}"\n`
    : "";
  const content = [
    "[Unit]",
    "Description=Astra Navi Unified Background Daemon",
    "After=graphical-session.target network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execStart}`,
    ...(envLine ? [envLine.trimEnd()] : []),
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
  };
}

export async function installServiceUnit(
  options: ServiceUnitOptions & { runSystemCommands?: boolean } = {},
): Promise<GeneratedServiceUnit & { installed: boolean; systemCommandRan: boolean }> {
  const unit = generateServiceUnit(options);
  await mkdir(dirname(unit.targetPath), { recursive: true, mode: 0o755 });
  await writeFile(unit.targetPath, unit.content, { encoding: "utf8", mode: 0o644 });

  let systemCommandRan = false;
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
      await execFileAsync(
        "schtasks.exe",
        ["/Create", "/TN", unit.unitName, "/XML", unit.targetPath, "/F"],
        { timeout: 5_000 },
      ).catch(() => undefined);
      systemCommandRan = true;
    }
  }

  return { ...unit, installed: true, systemCommandRan };
}

export async function uninstallServiceUnit(
  options: ServiceUnitOptions & { runSystemCommands?: boolean } = {},
): Promise<{ targetPath: string; removed: boolean }> {
  const platform = normalizeServicePlatform(options.platform ?? process.platform);
  const home = options.homeDir ?? homedir();
  const targetPath =
    options.targetPathOverride ?? resolveDefaultServiceUnitPath(platform, home, options.dataDir);

  if (options.runSystemCommands) {
    if (platform === "linux") {
      await execFileAsync("systemctl", ["--user", "disable", "--now", "astranavi-daemon.service"], {
        timeout: 5_000,
      }).catch(() => undefined);
    } else if (platform === "win32") {
      await execFileAsync("schtasks.exe", ["/Delete", "/TN", "AstraNaviDaemon", "/F"], {
        timeout: 5_000,
      }).catch(() => undefined);
    }
  }

  await rm(targetPath, { force: true });
  return { targetPath, removed: true };
}
