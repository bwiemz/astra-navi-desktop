import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateServiceUnit,
  installServiceUnit,
  uninstallServiceUnit,
} from "../src/daemon/serviceUnits.ts";

/**
 * An older version, given a data folder of the service's own, wrote the Windows task file
 * into it as `astranavi-daemon.xml` and, on macOS, what the daemon printed into its `logs/`.
 * Both are readable. Installing or removing the service clears them out of the data folder,
 * and touches nothing there that it cannot tell is its own. No system command is run.
 */

const tempDirs: string[] = [];
const savedDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

afterEach(async () => {
  if (savedDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = savedDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function rig(): Promise<{ root: string; home: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-service-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const dataDir = join(root, "data");
  await mkdir(home);
  await mkdir(dataDir);
  return { root, home, dataDir };
}

/** The task file as an older version wrote it into the data folder. */
function olderTaskFile(dataDir: string): string {
  return generateServiceUnit({
    platform: "win32",
    nodePath: "C:\\node.exe",
    cliPath: "C:\\astra\\cli.ts",
    dataDir,
    targetPathOverride: join(dataDir, "astranavi-daemon.xml"),
  }).content;
}

describe("a service unit for a data folder of its own leaves nothing readable there", () => {
  for (const action of ["install", "uninstall"] as const) {
    it(`${action} removes the task file an older version wrote into the data folder (Windows)`, async () => {
      const { home, dataDir } = await rig();
      const old = join(dataDir, "astranavi-daemon.xml");
      await writeFile(old, olderTaskFile(dataDir), { mode: 0o600 });

      const options = {
        platform: "win32" as const,
        homeDir: home,
        dataDir,
        runSystemCommands: false,
      };
      if (action === "install") {
        const installed = await installServiceUnit(options);
        expect(installed.targetPath.startsWith(dataDir)).toBe(false);
        expect(existsSync(installed.targetPath)).toBe(true);
      } else {
        await uninstallServiceUnit(options);
      }
      expect(existsSync(old)).toBe(false);
      expect(readdirSync(dataDir)).toEqual([]);
    });
  }

  it("leaves a file of that name that is not her task file, and a link of that name, where they are", async () => {
    const { root, home, dataDir } = await rig();
    const old = join(dataDir, "astranavi-daemon.xml");
    await writeFile(old, "<notes>the user's own file, by chance of the same name</notes>");
    const options = {
      platform: "win32" as const,
      homeDir: home,
      dataDir,
      runSystemCommands: false,
    };
    await installServiceUnit(options);
    await uninstallServiceUnit(options);
    expect(readFileSync(old, "utf8")).toContain("the user's own file");

    await rm(old);
    const elsewhere = join(root, "elsewhere.xml");
    await writeFile(elsewhere, olderTaskFile(dataDir));
    await symlink(elsewhere, old);
    await installServiceUnit(options);
    expect(existsSync(elsewhere)).toBe(true);
  });

  it("looks in the data folder in use when it is not named (`astra daemon unit install`)", async () => {
    const { home, dataDir } = await rig();
    process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
    const old = join(dataDir, "astranavi-daemon.xml");
    await writeFile(old, olderTaskFile(dataDir), { mode: 0o600 });
    await installServiceUnit({ platform: "win32", homeDir: home, runSystemCommands: false });
    expect(existsSync(old)).toBe(false);
  });

  it("never removes the task file it has just written, when the data folder in use is where the service keeps it", async () => {
    const { home } = await rig();
    process.env["ASTRA_NAVI_DATA_DIR"] = join(home, "AppData", "Local", "astra-navi");
    const installed = await installServiceUnit({
      platform: "win32",
      homeDir: home,
      runSystemCommands: false,
    });
    expect(installed.legacyCleared).toEqual([]);
    expect(readFileSync(installed.targetPath, "utf8")).toBe(installed.content);
  });

  it("moves what the daemon printed under an older macOS unit out of the data folder, beside the new logs, without writing over any", async () => {
    const { home, dataDir } = await rig();
    await mkdir(join(dataDir, "logs"));
    await writeFile(join(dataDir, "logs", "daemon.stdout.log"), "CanaryOldStdoutLog\n");
    await writeFile(join(dataDir, "logs", "daemon.stderr.log"), "CanaryOldStderrLog\n");
    const unit = generateServiceUnit({ platform: "darwin", homeDir: home, dataDir });
    // Its paths are joined by the system writing it: with `\` when that is Windows.
    const logsDir =
      /<string>([^<]+)[\\/]daemon\.stdout\.log<\/string>/.exec(unit.content)?.[1] ?? "";
    expect(logsDir.startsWith(home)).toBe(true);
    await mkdir(logsDir, { recursive: true });
    await writeFile(join(logsDir, "daemon.stderr.log"), "the new unit's own log\n");

    await installServiceUnit({
      platform: "darwin",
      homeDir: home,
      dataDir,
      runSystemCommands: false,
    });
    expect(existsSync(join(dataDir, "logs"))).toBe(false);
    expect(readdirSync(dataDir)).toEqual([]);
    expect(readFileSync(join(logsDir, "daemon.stdout.log"), "utf8")).toBe("CanaryOldStdoutLog\n");
    expect(readFileSync(join(logsDir, "daemon.stderr.log"), "utf8")).toBe(
      "the new unit's own log\n",
    );
    expect(readFileSync(join(logsDir, "daemon.stderr.from-data-folder.log"), "utf8")).toBe(
      "CanaryOldStderrLog\n",
    );
  });
});
