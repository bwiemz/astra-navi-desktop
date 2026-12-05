/**
 * Windows' own programs (PowerShell, cmd.exe, whoami, taskkill, schtasks, …), named by their
 * full paths under `%SystemRoot%\System32`: the one place that says where they are.
 *
 * A bare name such as "powershell.exe" is looked up by Windows in the current folder and then
 * on PATH, where any file of that name answers in its place: Git for Windows' `usr\bin`, a
 * folder a program added, or the folder the command runs in. And `SystemRoot` is only a
 * variable: taken as it stands, a `\\host\share` value has the program read from, and run
 * from, another machine, which is also offered this account's sign-in. So a program of
 * Windows' own is started only from a `SystemRoot` that is a local folder, by its full path,
 * and never looked up by name in its place; when that cannot be settled, whatever needed the
 * program is unavailable and says why.
 */
import { win32 } from "node:path";

import { isNetworkPath } from "./pathIdentity.ts";

/** Where each program of Windows' own that she starts lives, under `%SystemRoot%\System32`. */
const SYSTEM32_PROGRAMS = {
  "cmd.exe": ["cmd.exe"],
  "fsutil.exe": ["fsutil.exe"],
  "netsh.exe": ["netsh.exe"],
  "powershell.exe": ["WindowsPowerShell", "v1.0", "powershell.exe"],
  "schtasks.exe": ["schtasks.exe"],
  "taskkill.exe": ["taskkill.exe"],
  "where.exe": ["where.exe"],
  "whoami.exe": ["whoami.exe"],
} as const satisfies Record<string, readonly string[]>;

/** A program of Windows' own, by the file name it has in System32. */
export type WindowsSystemProgramName = keyof typeof SYSTEM32_PROGRAMS;

/** A variable's value as Windows reads it: its name in any case. */
export function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : env[key];
}

/** Windows' own folder from `SystemRoot`, or why it is refused (see `windowsSystemRoot`). */
function checkedSystemRoot(env: NodeJS.ProcessEnv): { root: string } | { refused: string } {
  const given = windowsEnvValue(env, "SystemRoot");
  const root = given?.trim() ?? "";
  if (
    !/^[A-Za-z]:[\\/]/.test(root) ||
    root.includes("\0") ||
    root.split(/[\\/]/).includes("..") ||
    isNetworkPath(root, "win32")
  ) {
    const shown = given === undefined ? "not set" : JSON.stringify(given);
    return {
      refused: `SystemRoot (${shown}) is not a local Windows folder (an absolute path on a local drive)`,
    };
  }
  return { root: win32.normalize(root) };
}

/**
 * Windows' own folder, from `SystemRoot` (read in any case). Only an absolute path on a local
 * drive (`C:\Windows`) is taken. Refused, with the reason, when it is not set, is empty, is
 * relative or drive-relative (`Windows`, `\Windows`, `C:Windows`), is a network or device name
 * (`\\host\share`, `//host/share`, `\\?\…`, `\\.\…`, the drive the home share is mapped to),
 * holds a NUL, or climbs with `..`.
 */
export function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const checked = checkedSystemRoot(env);
  if ("refused" in checked) {
    throw new Error(`${checked.refused}, so no program of Windows' own is started from it.`);
  }
  return checked.root;
}

/**
 * The full path of one of Windows' own programs, under `%SystemRoot%\System32` (PowerShell
 * under `WindowsPowerShell\v1.0`). Throws, saying why and that nothing else is looked up by
 * name, when `SystemRoot` is refused (see `windowsSystemRoot`). Whether the file is there is
 * not checked here: started by this path, a missing one fails to start, and nothing else is
 * tried.
 */
export function windowsSystemProgram(
  name: WindowsSystemProgramName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const checked = checkedSystemRoot(env);
  if ("refused" in checked) {
    throw new Error(
      `Windows' own ${name} is not started: ${checked.refused}, and no program of that name is looked up in its place.`,
    );
  }
  return win32.join(checked.root, "System32", ...SYSTEM32_PROGRAMS[name]);
}
