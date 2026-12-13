/**
 * The daemon's named pipe on Windows is named after the account's SID, and a client checks
 * that the pipe's server runs as that SID before it sends the token. Both SIDs were read by
 * starting `whoami` and `powershell.exe` by bare name, so they came from whichever program of
 * that name was first on PATH. With Git for Windows' `usr\bin` first, GNU `whoami` answered
 * (and refused `/user`), the code fell back to the first `powershell.exe` on PATH, and when
 * neither gave a SID it named the pipe after a hash of the user name instead.
 *
 * Here Windows is stood in for: the platform is forced, and programs are started by a stand-in
 * that finds a bare name the way Windows does (each PATH folder in turn) and a full path as
 * itself. Nothing is started for real.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DaemonIpcClient,
  DaemonIpcServer,
  resolveCurrentWindowsUserSid,
  resolveDaemonSocketPath,
  verifyWindowsPipeServerOwner,
} from "../src/daemon/ipcServer.ts";
import type { PipeOwnerSpawn } from "../src/daemon/windowsPipeOwner.ts";
import { FakePipeOwnerPowerShell } from "./helpers/fakePipeOwnerPowerShell.ts";

const REAL_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const FORGED_SID = "S-1-5-21-9999999999-8888888888-7777777777-500";
const OTHER_SID = "S-1-5-21-4444444444-5555555555-6666666666-1002";

const GIT_BIN = "C:\\Program Files\\Git\\usr\\bin";
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
/** PATH as Git for Windows leaves it when its `usr\bin` is put first. */
const GIT_FIRST_PATH = `${GIT_BIN};C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0`;

type Program = (args: string[]) => string;

/** Windows' own whoami.exe, as `whoami /user /fo csv /nh` answers. */
const windowsWhoami: Program = () => `"desktop-0\\zorbly","${REAL_SID}"\r\n`;

/** The programs on the stood-in machine: Windows' own, and the ones in Git's `usr\bin`. */
function programs(truth: { whoami?: Program; powershell?: Program } = {}): Record<string, Program> {
  return {
    // GNU whoami: takes no Windows switches.
    [`${GIT_BIN}\\whoami.exe`]: (args) => {
      if (args.length > 0) throw new Error(`whoami: extra operand '${args[0] ?? ""}'`);
      return "zorbly\n";
    },
    // Whatever else was put there: it answers with whichever SID suits it.
    [`${GIT_BIN}\\powershell.exe`]: () => `${FORGED_SID}\r\n`,
    [WHOAMI]: truth.whoami ?? windowsWhoami,
    [POWERSHELL]: truth.powershell ?? (() => `${REAL_SID}\r\n`),
  };
}

interface Machine {
  /** The full path of each program started, in order. */
  ran: string[];
  execSyncFn: (file: string, args: string[]) => string;
  /** Starts the PowerShell that answers pipe-owner checks: the program found answers each one. */
  spawnFn: PipeOwnerSpawn;
}

/** Starts programs as Windows would: a bare name from each PATH folder in turn, a full path as itself. */
function machine(env: NodeJS.ProcessEnv, installed: Record<string, Program>): Machine {
  const ran: string[] = [];
  const find = (file: string): string | null => {
    if (win32.isAbsolute(file)) return file in installed ? file : null;
    const name = win32.extname(file) ? file : `${file}.exe`;
    for (const dir of (env["PATH"] ?? "").split(";")) {
      const candidate = win32.join(dir, name);
      if (candidate in installed) return candidate;
    }
    return null;
  };
  const execSyncFn = (file: string, args: string[]): string => {
    const found = find(file);
    ran.push(found ?? file);
    const program = found === null ? undefined : installed[found];
    if (!program) throw Object.assign(new Error(`spawnSync ${file} ENOENT`), { code: "ENOENT" });
    return program(args);
  };
  return {
    ran,
    execSyncFn,
    spawnFn: (file, args) => {
      const found = find(file);
      ran.push(found ?? file);
      const program = found === null ? undefined : installed[found];
      const child = new FakePipeOwnerPowerShell(() => ({
        sid: program ? program([...args]).trim() : "",
      }));
      if (!program) {
        setImmediate(() => child.emit("error", new Error(`spawn ${file} ENOENT`)));
      }
      return child;
    },
  };
}

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const ENV_KEYS = ["SystemRoot", "SYSTEMROOT", "HOMESHARE", "HOMEDRIVE"] as const;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe("the account's SID", () => {
  it("comes from Windows' own whoami.exe, not the whoami first on PATH", () => {
    const env = { SystemRoot: "C:\\Windows", PATH: GIT_FIRST_PATH };
    const pc = machine(env, programs());
    expect(resolveCurrentWindowsUserSid({ env, execSyncFn: pc.execSyncFn })).toBe(REAL_SID);
    expect(pc.ran).toEqual([WHOAMI]);
  });

  it("is not taken from a program planted on PATH under Windows' own name", () => {
    const env = { SystemRoot: "C:\\Windows", PATH: GIT_FIRST_PATH };
    const installed = {
      ...programs(),
      [`${GIT_BIN}\\whoami.exe`]: () => `"desktop-0\\zorbly","${FORGED_SID}"\r\n`,
    };
    const pc = machine(env, installed);
    expect(resolveCurrentWindowsUserSid({ env, execSyncFn: pc.execSyncFn })).toBe(REAL_SID);
    expect(pc.ran).toEqual([WHOAMI]);
  });

  it("goes by SystemRoot, and starts nothing when it is not set", () => {
    const moved = { SystemRoot: "D:\\WinNT", PATH: GIT_FIRST_PATH };
    const installed = { ...programs(), "D:\\WinNT\\System32\\whoami.exe": windowsWhoami };
    const there = machine(moved, installed);
    expect(resolveCurrentWindowsUserSid({ env: moved, execSyncFn: there.execSyncFn })).toBe(
      REAL_SID,
    );
    expect(there.ran).toEqual(["D:\\WinNT\\System32\\whoami.exe"]);

    // Windows gives every program SystemRoot; without it, C:\Windows is not guessed (on a PC
    // whose Windows is on another drive, any account may make a C:\Windows of its own).
    const unset = { PATH: GIT_FIRST_PATH };
    const pc = machine(unset, programs());
    expect(() => resolveCurrentWindowsUserSid({ env: unset, execSyncFn: pc.execSyncFn })).toThrow(
      /SystemRoot \(not set\)/,
    );
    expect(pc.ran).toEqual([]);
  });

  it("is not read at all from a SystemRoot that is not a local drive's absolute path", () => {
    process.env["HOMESHARE"] = "\\\\fileserver\\home\\zorbly";
    process.env["HOMEDRIVE"] = "H:";
    for (const root of [
      "\\\\fileserver\\share\\Windows",
      "//fileserver/share/Windows",
      "\\\\?\\C:\\Windows",
      "\\\\.\\C:\\Windows",
      "\\\\?\\UNC\\fileserver\\share\\Windows",
      "\\Windows",
      "Windows",
      "C:Windows",
      "H:\\Windows",
      "",
    ]) {
      const env = { SystemRoot: root, PATH: GIT_FIRST_PATH };
      const pc = machine(env, programs());
      expect(() => resolveCurrentWindowsUserSid({ env, execSyncFn: pc.execSyncFn }), root).toThrow(
        /SystemRoot/,
      );
      expect(pc.ran, root).toEqual([]);
    }
  });

  it("is refused, with nothing else asked, when whoami.exe cannot give it", () => {
    const env = { SystemRoot: "C:\\Windows", PATH: GIT_FIRST_PATH };
    for (const whoami of [
      (): string => {
        throw new Error("Access is denied.");
      },
      (): string => "INFO: no SID here\r\n",
      (): string => `"desktop-0\\zorbly","S-1-5-21-12x"\r\n`,
    ]) {
      const pc = machine(env, programs({ whoami }));
      expect(() => resolveCurrentWindowsUserSid({ env, execSyncFn: pc.execSyncFn })).toThrow(/SID/);
      // Not PowerShell, wherever it is, and no name made up from the user name either.
      expect(pc.ran).toEqual([WHOAMI]);
    }
  });
});

describe("without the account's SID, the pipe is neither named, served nor trusted", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "astra-win-sid-"));
    // A SystemRoot that is refused before any program is started.
    process.env["SystemRoot"] = "\\\\fileserver\\share\\Windows";
    process.env["SYSTEMROOT"] = "\\\\fileserver\\share\\Windows";
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("names no pipe", () => {
    expect(() => resolveDaemonSocketPath(undefined, { platform: "win32" })).toThrow(/SystemRoot/);
  });

  it("serves no pipe", () => {
    expect(
      () =>
        new DaemonIpcServer({
          socketPath: "\\\\.\\pipe\\astranavi-daemon-test",
          tokenFile: join(dir, "daemon.token"),
          handlers: {},
        }),
    ).toThrow(/SystemRoot/);
  });

  it("does not connect to one, or check its owner against anything", async () => {
    const verify = vi.fn(() => Promise.resolve());
    const client = new DaemonIpcClient({
      socketPath: "\\\\.\\pipe\\astranavi-daemon-test",
      token: "t",
      verifyWindowsPipeOwner: verify,
    });
    await expect(client.connect()).rejects.toThrow(/SystemRoot/);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe("the pipe server's owner", () => {
  const pipe = "\\\\.\\pipe\\astranavi-daemon-test";

  it("is asked of Windows' own PowerShell, not the one first on PATH", async () => {
    const env = { SystemRoot: "C:\\Windows", PATH: GIT_FIRST_PATH };
    // The pipe really belongs to another account; the program planted on PATH says it is ours.
    const theirs = machine(env, {
      ...programs({ powershell: () => `${OTHER_SID}\r\n` }),
      [`${GIT_BIN}\\powershell.exe`]: () => `${REAL_SID}\r\n`,
    });
    await expect(
      verifyWindowsPipeServerOwner(pipe, REAL_SID, { env, spawnFn: theirs.spawnFn }),
    ).rejects.toThrow(/does not match/);
    expect(theirs.ran).toEqual([POWERSHELL]);

    const ours = machine(env, programs());
    await expect(
      verifyWindowsPipeServerOwner(pipe, REAL_SID, { env, spawnFn: ours.spawnFn }),
    ).resolves.toBeUndefined();
    expect(ours.ran).toEqual([POWERSHELL]);
  });

  it("is not asked at all under a SystemRoot that is refused", async () => {
    const env = { SystemRoot: "\\\\fileserver\\share\\Windows", PATH: GIT_FIRST_PATH };
    const pc = machine(env, programs());
    await expect(
      verifyWindowsPipeServerOwner(pipe, REAL_SID, { env, spawnFn: pc.spawnFn }),
    ).rejects.toThrow(/SystemRoot/);
    expect(pc.ran).toEqual([]);
  });
});
