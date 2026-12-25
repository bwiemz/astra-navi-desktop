import { execFile } from "node:child_process";
import { windowsSystemProgram } from "./windowsPrograms.ts";
import { processStartTime } from "./workspaceXDisplay.ts";

const ASK_TIMEOUT_MS = 10_000;

function runProgram(program: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      program,
      [...args],
      {
        env: { ...process.env, LC_ALL: "C" },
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
