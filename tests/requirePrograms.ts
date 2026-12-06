/**
 * Checked by both Vitest configs while they load, in Vitest's main process, before any test file
 * (as `requireNode.ts` is). On Windows it checks that the programs the suites run are on PATH.
 *
 * Windows has none of them, and Git for Windows brings them all. Without them about seventy tests
 * fail one by one, with "spawn openssl ENOENT", a file a command never wrote, or a step that
 * reports exit code 1, which reads like seventy product faults. So stop before anything runs,
 * once, with one message that says what is missing and what to do.
 *
 * Checked as the config loads, not in a global setup: Vitest reports a global setup that throws
 * only after "No test files found, exiting with code 1" and its include patterns, which is read
 * first and is not the reason. A config that throws stops Vitest with the message as its startup
 * error, and with nothing else.
 */
import { statSync } from "node:fs";
import { win32 } from "node:path";

/** What the suites run on Windows, and why each is needed there. */
export const WINDOWS_TEST_PROGRAMS: readonly { readonly name: string; readonly why: string }[] = [
  { name: "git", why: "tests make repositories and hash files with it" },
  { name: "sh", why: "the scripts her other machines run are tested in it" },
  {
    name: "printf",
    why: "her test commands write files with it (cmd.exe finds it on PATH)",
  },
  { name: "sleep", why: "her test missions wait with it (cmd.exe finds it on PATH)" },
  { name: "openssl", why: "her Station makes its certificate with it" },
];

/**
 * The names in `programs` that no folder on `env`'s PATH holds. A name is found as Node finds a
 * program it is asked to start by name on Windows: in a PATH folder, as itself or with `.com` or
 * `.exe` added. `isFile` says whether a file is there (a stand-in in tests).
 */
export function missingWindowsPrograms(
  programs: readonly string[],
  env: NodeJS.ProcessEnv,
  isFile: (path: string) => boolean,
): string[] {
  // Windows' own environment is case-blind (`Path` is the usual spelling); a plain object is not.
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const folders = (pathKey === undefined ? "" : (env[pathKey] ?? ""))
    .split(win32.delimiter)
    .map((folder) => folder.trim().replace(/^"(.*)"$/, "$1"))
    .filter((folder) => folder !== "");
  return programs.filter(
    (name) =>
      !folders.some((folder) =>
        ["", ".com", ".exe"].some((ext) => isFile(win32.join(folder, `${name}${ext}`))),
      ),
  );
}

/** The message to stop on when `missing` is not empty, or null. */
export function missingProgramsMessage(missing: readonly string[]): string | null {
  if (missing.length === 0) return null;
  const why = WINDOWS_TEST_PROGRAMS.filter((program) => missing.includes(program.name)).map(
    (program) => `  ${program.name}: ${program.why}`,
  );
  return [
    `These tests run programs that are not on PATH: ${missing.join(", ")}. Nothing was run.`,
    ...why,
    "The suites need Git for Windows' tools on PATH. Run them from Git Bash, or add " +
      "<Git>\\usr\\bin and <Git>\\cmd to PATH (for a default install, " +
      "C:\\Program Files\\Git\\usr\\bin and C:\\Program Files\\Git\\cmd), then run again.",
  ].join("\n");
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * On Windows (`platform`), throws with the message above when a program is not on `env`'s PATH.
 * Elsewhere it checks nothing.
 */
export function assertWindowsPrograms(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isFileAt: (path: string) => boolean = isFile,
): void {
  if (platform !== "win32") return;
  const names = WINDOWS_TEST_PROGRAMS.map((program) => program.name);
  const problem = missingProgramsMessage(missingWindowsPrograms(names, env, isFileAt));
  if (problem) throw new Error(problem);
}
