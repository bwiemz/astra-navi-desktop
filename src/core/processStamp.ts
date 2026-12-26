import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { processIsAlive } from "./cryptoPrimitives.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";
import { processStartTime } from "./workspaceXDisplay.ts";

const ASK_TIMEOUT_MS = 10_000;

function runProgram(program: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      program,
      [...args],
      {
        // The same words for one moment, whatever language and time zone he changes to.
        env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
        timeout: ASK_TIMEOUT_MS,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) rejectPromise(error);
        else resolvePromise(stdout);
      },
    );
  });
}

/**
 * When a process started, as its own system says it. Systems hand a process number out again
 * once it is free; the number together with this names one process for good. Null when the
 * process is gone or the system does not say.
 */
export async function processStartStamp(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: (program: string, args: readonly string[]) => Promise<string> = runProgram,
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "linux") return processStartTime(pid);
  try {
    const answer =
      platform === "win32"
        ? await run(windowsSystemProgram("powershell.exe"), [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
          ])
        : await run("/bin/ps", ["-o", "lstart=", "-p", String(pid)]);
    return answer.trim().replace(/\s+/g, " ") || null;
  } catch {
    return null;
  }
}

/** A process, by its number and when it started: numbers are given out again. */
export interface NotedProcess {
  pid: number;
  /** Null until the system has said it, or when it can't. */
  started: string | null;
}

export function asNotedProcess(value: unknown): NotedProcess | null {
  if (typeof value !== "object" || value === null) return null;
  const { pid, started } = value as { pid?: unknown; started?: unknown };
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return null;
  return { pid, started: typeof started === "string" ? started : null };
}

let ownStart: Promise<string | null> | null = null;

/** When this process started. Some systems take a second to say so the first time. */
export function ownStartStamp(): Promise<string | null> {
  ownStart ??= processStartStamp(process.pid);
  return ownStart;
}

/** Whether a noted run of the app is another one than this, and still open; so it is in doubt. */
export async function isOtherRunOpen(app: NotedProcess): Promise<boolean> {
  if (app.pid === process.pid || !processIsAlive(app.pid)) return false;
  const now = await processStartStamp(app.pid);
  return now === null || app.started === null || now === app.started;
}

/** The program file a process runs, as its own system names it; null when that is not known. */
export async function processProgram(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: (program: string, args: readonly string[]) => Promise<string> = runProgram,
): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    // Linux adds this to the name of a file that was replaced or removed while it runs.
    if (platform === "linux") {
      return (await readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, "");
    }
    const answer =
      platform === "win32"
        ? await run(windowsSystemProgram("powershell.exe"), [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction Stop).Path`,
          ])
        : await run("/bin/ps", ["-o", "comm=", "-p", String(pid)]);
    return answer.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The folders that the processes of a POSIX process group work in. A group outlives the process
 * it is named after, and no new process gets its number until the last one of it is gone. Empty
 * when nothing of the group is left; null when there is something and the system does not say
 * where. Windows has no such groups.
 */
export async function processGroupFolders(
  group: number,
  platform: NodeJS.Platform = process.platform,
  run: (program: string, args: readonly string[]) => Promise<string> = runProgram,
): Promise<string[] | null> {
  if (platform === "win32" || !Number.isInteger(group) || group <= 1) return [];
  try {
    process.kill(-group, 0);
  } catch {
    // Gone, or all of it belongs to somebody else.
    return [];
  }
  try {
    if (platform === "linux") return await linuxGroupFolders(group);
    // Every process as `p<number>`, the kind of file as `f`, its folder as `n<path>`.
    const answer = await run("/usr/sbin/lsof", ["-a", "-g", String(group), "-d", "cwd", "-Fn"]);
    return answer
      .split("\n")
      .filter((line) => line.startsWith("n"))
      .map((line) => line.slice(1));
  } catch {
    return null;
  }
}

async function linuxGroupFolders(group: number): Promise<string[]> {
  const folderOf = async (pid: string): Promise<string | null> => {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      // After the program's name in brackets: its state, its parent and its group.
      const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
      return fields[2] === String(group) ? await readlink(`/proc/${pid}/cwd`) : null;
    } catch {
      // Ended meanwhile, or not ours to look at.
      return null;
    }
  };
  const processes = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  return (await Promise.all(processes.map(folderOf))).filter((folder) => folder !== null);
}
