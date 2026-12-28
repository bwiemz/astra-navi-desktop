/**
 * The passphrase that opens her data may be given in ASTRA_NAVI_PASSPHRASE. Each program of
 * hers takes it out of its own environment as it starts, so the commands she runs, the model
 * and voice servers, and anything else it starts are never handed it. Only the background
 * service, which has to open her data, is started with it.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { PASSPHRASE_ENV } from "../src/core/secrets.ts";
import { runCommand } from "../src/core/shell.ts";

const execFileAsync = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "cli", "index.ts");

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/**
 * Prints the passphrase variable as the program running it sees it, or `unset`. Run by Node
 * itself, so it reads the same on every system: a shell's own way of naming a variable is
 * not, and cmd.exe has no `\${NAME-unset}` (it handed that text to the program as it was).
 */
const PROBE_SCRIPT = `process.stdout.write(process.env.${PASSPHRASE_ENV} ?? 'unset')`;

/**
 * The probe as a command line for her shell: bash elsewhere, cmd.exe on Windows. Inside
 * double quotes neither shell changes this text: it holds no `$`, backquote or `\\` (bash)
 * and no `%` or `!` (cmd.exe), and each passes the quoted words to Node as two arguments.
 */
function probeCommand(): string {
  return `"${process.execPath}" -e "${PROBE_SCRIPT}"`;
}

/**
 * Loaded before the CLI: when the CLI starts the background service, it reports what that
 * would have been handed instead of starting it; at exit, it reports whether the variable is
 * still in the CLI's own environment and what a program the CLI starts would see.
 */
const PRELOAD = `
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const { EventEmitter } = require("node:events");
const cp = require("node:child_process");
const realSpawn = cp.spawn;
cp.spawn = (command, args, options) => {
  if (Array.isArray(args) && args.includes("--foreground")) {
    const handed = options?.env?.["${PASSPHRASE_ENV}"];
    process.stderr.write("\\nSERVICE_HANDED=" + (handed === undefined ? "nothing" : handed) + "\\n");
    // No service runs here: this one ends at once, and the command says so instead of waiting.
    const service = Object.assign(new EventEmitter(), { pid: 4242, unref() {} });
    setImmediate(() => service.emit("exit", 42, null));
    return service;
  }
  return realSpawn(command, args, options);
};
syncBuiltinESMExports();
process.on("exit", () => {
  const inEnv = "${PASSPHRASE_ENV}" in process.env;
  const child = cp.spawnSync(process.execPath, ["-e", ${JSON.stringify(PROBE_SCRIPT)}], { encoding: "utf8" });
  process.stderr.write("\\nIN_OWN_ENV=" + (inEnv ? "yes" : "no") + "\\nCHILD_SEES=" + child.stdout + "\\n");
});
`;

async function runCliProcess(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  preload: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, CLI, ...args],
      { env, timeout: 60_000 },
    );
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: unknown; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : -1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("the passphrase to her data is kept from the programs she starts", () => {
  it("is not handed to a command she runs", async () => {
    // tests/setup.ts gives every test a passphrase in the environment, as a user may.
    expect(process.env[PASSPHRASE_ENV]?.length ?? 0).toBeGreaterThan(0);
    const cwd = await tempDir("astranavi-kept-cmd-");
    const command = probeCommand();
    expect(PROBE_SCRIPT).not.toMatch(/[$`\\%!"]/);
    const result = await runCommand(command, { cwd, timeoutMs: 10_000 });
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toBe("unset");
    // The probe does see the variable when a program is handed it: `unset` is not all it says.
    const seen = await execFileAsync(process.execPath, ["-e", PROBE_SCRIPT], {
      env: { ...process.env, [PASSPHRASE_ENV]: "handed" },
    });
    expect(seen.stdout).toBe("handed");
  });

  it("is taken out of the CLI's environment as it starts, still opens her data, and is handed only to the background service", async () => {
    const root = await tempDir("astranavi-kept-cli-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const preload = join(root, "preload.mjs");
    await writeFile(preload, PRELOAD, "utf8");
    const passphrase = "kept-from-children-not-a-secret";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ASTRA_NAVI_DATA_DIR: dataDir,
      ASTRA_NAVI_NO_OS_KEYRING: "1",
      [PASSPHRASE_ENV]: passphrase,
    };

    // Her data is made, and opened again, with the passphrase the CLI took out of its environment.
    for (let run = 0; run < 2; run++) {
      const opened = await runCliProcess(["config", "show"], env, preload);
      expect(opened.stderr).toContain("IN_OWN_ENV=no");
      expect(opened.stderr).toContain("CHILD_SEES=unset");
      expect(opened.stderr).not.toContain(passphrase);
      expect(opened.code, opened.stderr).toBe(0);
    }

    // It is that passphrase that opens it: another one does not.
    const wrong = await runCliProcess(
      ["config", "show"],
      { ...env, [PASSPHRASE_ENV]: "some-other-passphrase" },
      preload,
    );
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toMatch(/passphrase does not unlock/i);

    // The background service opens her data, so it alone is handed the passphrase back.
    const started = await runCliProcess(["daemon", "start"], env, preload);
    expect(started.code, started.stderr).toBe(1);
    expect(started.stderr).toContain("it ended with exit code 42");
    expect(started.stderr).toContain(`SERVICE_HANDED=${passphrase}`);
    expect(started.stderr).toContain("IN_OWN_ENV=no");
    expect(started.stderr).toContain("CHILD_SEES=unset");
  }, 180_000);
});
