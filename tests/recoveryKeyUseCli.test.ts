import { spawn, type ChildProcess } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, type CliOutputStream } from "../src/cli/index.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { OsKeyringProbeResult } from "../src/core/secrets.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { fileKeyring } from "./helpers/fileKeyring.ts";
import { memoryKeyring, PROBE } from "./helpers/zpDataDir.ts";

/**
 * `astra recovery-key use`: unlocking her data with the recovery key from the command line.
 * The key is typed (not shown) or piped in, never taken as an argument; the command refuses
 * while her data is open in another of her programs; and it ends with the data opening by the
 * usual means at the next start (the OS keyring, or a new passphrase where there is none).
 */

const dirs: string[] = [];
const daemons: AstraDaemon[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function capture(isTTY: boolean): { stream: CliOutputStream; text: () => string } {
  let text = "";
  return {
    stream: {
      isTTY,
      write: (chunk: string) => {
        text += chunk;
      },
    },
    text: () => text,
  };
}

function input(typed: string, isTTY: boolean): NodeJS.ReadableStream {
  const stream = new PassThrough() as PassThrough & { isTTY?: boolean };
  if (isTTY) stream.isTTY = true;
  stream.end(typed);
  return stream;
}

const NO_OS_KEYRING: OsKeyringProbeResult = {
  available: false,
  backendName: "none",
  probe: { platform: "linux", safeStorageAvailable: false, hasSecretService: false },
};

/** Keyring-held data with a note and a saved recovery key, copied to another computer. */
async function lockedElsewhere(): Promise<{
  dataDir: string;
  workspace: string;
  recoveryKey: string;
  socketDir: string;
}> {
  delete process.env["ASTRA_NAVI_PASSPHRASE"];
  const first = await tempDir("astra-rkuse-first-");
  const workspace = await tempDir("astra-rkuse-ws-");
  const daemon = new AstraDaemon({
    dataDirOverride: first,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...fileKeyring(await tempDir("astra-rkuse-ks-")),
  });
  daemons.push(daemon);
  await daemon.start();
  await daemon.getMemoryStore()?.save({ kind: "fact", text: "CLI recovery canary" });
  const recoveryKey = daemon.getEncryptedStore()?.takePendingRecoveryKey() ?? "";
  expect(daemon.getEncryptedStore()?.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
  await daemon.stop();
  const dataDir = join(await tempDir("astra-rkuse-second-"), "data");
  await cp(first, dataDir, { recursive: true });
  return { dataDir, workspace, recoveryKey, socketDir: await tempDir("astra-rkuse-sock-") };
}

async function snapshot(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of (await readdir(dir)).sort()) {
    try {
      out.set(name, (await readFile(join(dir, name))).toString("base64"));
    } catch {
      out.set(name, "<folder>");
    }
  }
  return out;
}

async function use(
  options: {
    dataDir: string;
    socketDir: string;
    stdin: NodeJS.ReadableStream;
    osKeyring?: OsKeyringProbeResult;
    tty?: boolean;
  },
  extra: string[] = [],
): Promise<{ code: number; out: string; err: string }> {
  const out = capture(false);
  const err = capture(options.tty === true);
  const code = await runCli(["recovery-key", "use", ...extra], {
    stdout: out.stream,
    stderr: err.stream,
    stdin: options.stdin,
    dataDir: options.dataDir,
    osKeyring: () => options.osKeyring ?? NO_OS_KEYRING,
    createClient: () =>
      new DaemonIpcClient({
        socketPath: join(options.socketDir, "daemon.sock"),
        tokenFile: join(options.socketDir, "daemon.token"),
      }),
    createDaemon: () => {
      throw new Error("recovery-key use must not start a daemon");
    },
  });
  return { code, out: out.text(), err: err.text() };
}

async function notesAt(
  dataDir: string,
  workspace: string,
  key: { passphrase: string } | { keyring: ReturnType<typeof memoryKeyring> },
): Promise<string[]> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...("passphrase" in key
      ? { encryptionPassphrase: key.passphrase }
      : { keyring: key.keyring, secretBackend: PROBE }),
  });
  daemons.push(daemon);
  await daemon.start();
  const notes = (daemon.getMemoryStore()?.all() ?? []).map((m) => m.text);
  await daemon.stop();
  return notes;
}

describe("astra recovery-key use", () => {
  it("piped in on a computer with no keyring: sets the new passphrase, and the data opens with it at every start", async () => {
    const { dataDir, workspace, recoveryKey, socketDir } = await lockedElsewhere();
    const run = await use({
      dataDir,
      socketDir,
      stdin: input(`${recoveryKey}\ncli-new-passphrase\n`, false),
    });
    expect(run.err).not.toContain(recoveryKey);
    expect(run.out).not.toContain(recoveryKey);
    expect(run.err).not.toContain("cli-new-passphrase");
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/ASTRA_NAVI_PASSPHRASE/);
    for (let i = 0; i < 2; i += 1) {
      expect(await notesAt(dataDir, workspace, { passphrase: "cli-new-passphrase" })).toContain(
        "CLI recovery canary",
      );
    }
  });

  it("on a computer whose OS keyring was refused: says why before asking for the new passphrase", async () => {
    const { dataDir, recoveryKey, socketDir } = await lockedElsewhere();
    const reason =
      "The OS keyring is unavailable on this computer (her data key is sealed through Windows' own PowerShell): Windows' own powershell.exe is not started: SystemRoot (\"\\\\\\\\198.51.100.7\\\\share\\\\Windows\") is not a local Windows folder (an absolute path on a local drive), and no program of that name is looked up in its place.";
    const run = await use({
      dataDir,
      socketDir,
      stdin: input(`${recoveryKey}\ncli-new-passphrase\n`, false),
      osKeyring: { ...NO_OS_KEYRING, reason },
    });
    expect(run.code).toBe(0);
    expect(run.err).toContain(reason);
    expect(run.err.indexOf(reason)).toBeLessThan(run.err.indexOf("no usable OS keyring"));
  });

  it("typed in a terminal where an OS keyring is usable: puts the key back in it, echoing nothing", async () => {
    const { dataDir, workspace, recoveryKey, socketDir } = await lockedElsewhere();
    const keyring = memoryKeyring();
    const run = await use({
      dataDir,
      socketDir,
      tty: true,
      stdin: input(`${recoveryKey}\n`, true),
      osKeyring: { available: true, backendName: "secret-tool", keyring, probe: PROBE },
    });
    expect(run.code).toBe(0);
    expect(run.err).toContain("not shown as you type");
    expect(run.err).not.toContain(recoveryKey);
    expect(run.out).not.toContain(recoveryKey);
    expect(run.out).toMatch(/OS keyring/);
    expect(keyring.map.size).toBe(1);
    expect(await notesAt(dataDir, workspace, { keyring })).toContain("CLI recovery canary");
  });

  it("in a terminal, the new passphrase is asked twice and refused when the two differ", async () => {
    const { dataDir, recoveryKey, socketDir } = await lockedElsewhere();
    const before = await snapshot(dataDir);
    const run = await use({
      dataDir,
      socketDir,
      tty: true,
      stdin: input(`${recoveryKey}\nfirst-try\nsecond-try\n`, true),
    });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/not the same/);
    expect(run.err).not.toContain("first-try");
    expect(await snapshot(dataDir)).toEqual(before);
  });

  it("refuses a key given as an argument, a wrong key, and no key, changing nothing", async () => {
    const { dataDir, recoveryKey, socketDir } = await lockedElsewhere();
    const before = await snapshot(dataDir);

    const asArgument = await use({ dataDir, socketDir, stdin: input("", false) }, [recoveryKey]);
    expect(asArgument.code).toBe(1);
    expect(asArgument.err).toMatch(/command line can be read by other programs/);

    const wrongKey = `ANRK1-${"0".repeat(64)}`;
    const wrong = await use({ dataDir, socketDir, stdin: input(`${wrongKey}\npass\n`, false) });
    expect(wrong.code).toBe(1);
    expect(wrong.err).toMatch(/did not unlock/);

    const empty = await use({ dataDir, socketDir, stdin: input("", false) });
    expect(empty.code).toBe(1);
    expect(empty.err).toMatch(/No recovery key was given/);
    expect(await snapshot(dataDir)).toEqual(before);
  });

  it("refuses while her daemon is running, or her records are open in another program", async () => {
    const { dataDir, workspace, recoveryKey, socketDir } = await lockedElsewhere();
    // A copy of the folder kept by a running daemon (its own keyring opens it).
    const keystore = await tempDir("astra-rkuse-running-ks-");
    const runningDir = await tempDir("astra-rkuse-running-");
    const running = new AstraDaemon({
      dataDirOverride: runningDir,
      workspaceDirOverride: workspace,
      socketPath: join(socketDir, "daemon.sock"),
      tokenFile: join(socketDir, "daemon.token"),
      skipBackgroundTimers: true,
      ...fileKeyring(keystore),
    });
    daemons.push(running);
    await running.start();
    const before = await snapshot(dataDir);
    const whileRunning = await use({
      dataDir,
      socketDir,
      stdin: input(`${recoveryKey}\npass\n`, false),
    });
    expect(whileRunning.code).toBe(1);
    expect(whileRunning.err).toMatch(/Astra Navi is running/);
    expect(await snapshot(dataDir)).toEqual(before);
    await running.stop();

    // Another program of hers with her.db open (here: its own process).
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(process.argv[1]);
         db.prepare("SELECT count(*) FROM sqlite_master").get();
         process.stdout.write("open\\n");
         setInterval(() => {}, 1000);`,
        join(dataDir, "her.db"),
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    children.push(holder);
    // A holder that cannot start (or dies) says so at once, rather than leaving this waiting
    // for its "open" until the test's time runs out.
    await new Promise<void>((resolve, reject) => {
      holder.stdout?.once("data", () => resolve());
      holder.once("error", reject);
      holder.once("exit", (code, signal) =>
        reject(new Error(`the holder ended before opening her.db (${String(code ?? signal)})`)),
      );
    });
    // As the folder is while that program has it open (with its side files).
    const whileHeld = await snapshot(dataDir);
    const whileOpen = await use({
      dataDir,
      socketDir: await tempDir("astra-rkuse-nosock-"),
      stdin: input(`${recoveryKey}\npass\n`, false),
    });
    expect(whileOpen.code).toBe(1);
    expect(whileOpen.err).toMatch(/open in another of her programs/);
    expect(await snapshot(dataDir)).toEqual(whileHeld);
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));

    // Closed: now it goes ahead.
    const after = await use({
      dataDir,
      socketDir: await tempDir("astra-rkuse-nosock-"),
      stdin: input(`${recoveryKey}\nfinally-passphrase\n`, false),
    });
    expect(after.code).toBe(0);
    new EncryptedStore({ dataDir, passphrase: "finally-passphrase" }).verifyKeyAccess();
  });

  it("--passphrase is a switch: a passphrase after it on the command line is refused", async () => {
    const { dataDir, recoveryKey, socketDir } = await lockedElsewhere();
    const before = await snapshot(dataDir);
    const run = await use({ dataDir, socketDir, stdin: input(`${recoveryKey}\n`, false) }, [
      "--passphrase",
      "typed-on-the-command-line",
    ]);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/command line can be read by other programs/);

    // Written with "=", where a keyring would otherwise have let it go unused and unsaid.
    const keyring = memoryKeyring();
    const joined = await use(
      {
        dataDir,
        socketDir,
        stdin: input(`${recoveryKey}\n`, false),
        osKeyring: { available: true, backendName: "secret-tool", keyring, probe: PROBE },
      },
      ["--passphrase=typed-on-the-command-line"],
    );
    expect(joined.code).toBe(1);
    expect(joined.err).toMatch(/command line can be read by other programs/);
    expect(keyring.map.size).toBe(0);
    expect(await snapshot(dataDir)).toEqual(before);
  });
});
