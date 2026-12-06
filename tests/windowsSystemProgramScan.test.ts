/**
 * No file under src/ starts one of Windows' own programs by a bare name.
 *
 * A bare "powershell.exe", "whoami" or "cmd" is looked up by Windows in the current folder and
 * then on PATH, where any file of that name answers in its place; and a `SystemRoot` taken as
 * it stands can name another machine. Windows' own programs are named in one place,
 * `windowsSystemProgram` in src/core/windowsPrograms.ts, by their full paths under a checked
 * `SystemRoot`. This test reads every source file and fails on a bare name, so a new one is
 * caught before it ships.
 *
 * What counts as starting a program: the first argument of a call whose function is named like
 * spawn/exec/run (`spawn`, `execFileSync`, `execFileAsync`, `this.execFileFn`, `env.runCommand`,
 * `execRunner`, `runFile`, `runSync`, …), and the value of a `command`, `cmd`, `program`, `bin`,
 * `exe`, `file` or `executable` property (the program a worker, plan or contract object is later
 * started with) or of a `shell` property (Node's spawn option naming the shell it runs in),
 * written out or as a shorthand `{ program }`. A string there, a `const`/`let` or a parameter
 * default whose value is one, or either side of a `?:`/`??`/`||` of them, is read; its first
 * word is the program. Not followed: a value built with `${…}` or `+`, or read back from another
 * object's field.
 *
 * Flagged there: a Windows program by bare name (any case, with or without `.exe`/`.com`), and
 * a path into Windows' folder on a fixed drive (`C:\Windows\…`), which skips the `SystemRoot`
 * check the same way.
 *
 * Allowed, because none of it starts a program on this computer by that name:
 * - names in rule and data tables (`riskRules.ts`, `mcpClient.ts`'s shell list, the terminal
 *   names in `platform/windows.ts` and `platform/safety.ts`): what her commands are judged by;
 * - the `schtasks.exe …` lines in `serviceUnits.ts`'s `installInstructions`: text shown to the
 *   user to type;
 * - the `.wsb` LogonCommand in `platform/winSandbox.ts`: run by Windows Sandbox inside its own
 *   fresh guest, never on the host;
 * - any program that is not one of Windows' own (git, node, uv, python, bwrap, …). nvidia-smi,
 *   which comes with the graphics driver, is checked as one: see `nvidiaSmiProgram`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");

/** Windows' own programs (and PowerShell 7), by name without `.exe`, lower case. */
const WINDOWS_PROGRAMS = new Set([
  "attrib",
  "bcdedit",
  "bitsadmin",
  "cacls",
  "certutil",
  "clip",
  "cmd",
  "conhost",
  "cscript",
  "diskpart",
  "explorer",
  "findstr",
  "fsutil",
  "getmac",
  "icacls",
  "ipconfig",
  "mountvol",
  "msiexec",
  "mshta",
  "net",
  "net1",
  "netsh",
  // The NVIDIA driver's: in System32 on modern drivers, `NVIDIA Corporation\NVSMI` on older
  // ones. A bare name is found in the current folder first (`nvidiaSmiProgram` names it).
  "nvidia-smi",
  "powershell",
  // Not in System32 (PowerShell 7 installs elsewhere), but a bare "pwsh" is a shell found on
  // PATH: listed so starting one is a decision, not an accident.
  "pwsh",
  "quser",
  "qwinsta",
  "reg",
  "regsvr32",
  "robocopy",
  "rundll32",
  "sc",
  "schtasks",
  "setx",
  "systeminfo",
  "takeown",
  "tasklist",
  "taskkill",
  "tzutil",
  "vssadmin",
  "w32tm",
  "wevtutil",
  "where",
  "whoami",
  "wmic",
  "wscript",
  "wsl",
  "xcopy",
]);

/** A function that starts the program named by its first argument. */
const STARTS_A_PROGRAM = /^(?:spawn|exec|run)|(?:Spawn|Exec|Run)(?:[A-Z]|$)/;
/** An object property whose value is the program it is later started with. */
const PROGRAM_PROPERTIES = new Set([
  "bin",
  "cmd",
  "command",
  "exe",
  "executable",
  "file",
  "program",
  "shell",
]);

/** Why a program named like this is refused, or null when it is not. */
function refusedProgram(value: string): string | null {
  const first =
    value
      .trim()
      .split(/\s+/)[0]
      ?.replace(/^["']|["']$/g, "") ?? "";
  if (/^[A-Za-z]:[\\/]+windows(?:[\\/]|$)/i.test(first)) {
    return `"${first}" names Windows' folder on a fixed drive instead of windowsSystemProgram`;
  }
  if (/[\\/]/.test(first)) return null;
  const name = first.toLowerCase().replace(/\.(?:exe|com)$/, "");
  return WINDOWS_PROGRAMS.has(name)
    ? `"${first}" is one of Windows' own programs by a bare name; use windowsSystemProgram`
    : null;
}

interface BareProgramHit {
  file: string;
  line: number;
  why: string;
  code: string;
}

function calleeName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return null;
}

function propertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return null;
}

/** Every bare Windows program a source text starts, by the rules above. */
function bareWindowsProgramsIn(fileName: string, text: string): BareProgramHit[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  // What a name may hold: every variable's initializer and parameter's default in the file.
  const values = new Map<string, ts.Expression[]>();
  const remember = (name: ts.BindingName, value: ts.Expression | undefined): void => {
    if (!value || !ts.isIdentifier(name)) return;
    values.set(name.text, [...(values.get(name.text) ?? []), value]);
  };
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node))
      remember(node.name, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(source);

  const literals = (node: ts.Expression, depth = 0): string[] => {
    if (depth > 6) return [];
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
    if (ts.isConditionalExpression(node)) {
      return [...literals(node.whenTrue, depth + 1), ...literals(node.whenFalse, depth + 1)];
    }
    if (
      ts.isBinaryExpression(node) &&
      [
        ts.SyntaxKind.QuestionQuestionToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.AmpersandAmpersandToken,
      ].includes(node.operatorToken.kind)
    ) {
      return [...literals(node.left, depth + 1), ...literals(node.right, depth + 1)];
    }
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node)
    ) {
      return literals(node.expression, depth + 1);
    }
    if (ts.isIdentifier(node)) {
      return (values.get(node.text) ?? []).flatMap((value) => literals(value, depth + 1));
    }
    return [];
  };

  const hits: BareProgramHit[] = [];
  const check = (at: ts.Node, program: ts.Expression): void => {
    for (const value of literals(program)) {
      const why = refusedProgram(value);
      if (why === null) continue;
      const { line } = source.getLineAndCharacterOfPosition(at.getStart(source));
      hits.push({ file: fileName, line: line + 1, why, code: at.getText(source).slice(0, 120) });
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      const first = node.arguments[0];
      if (name !== null && first !== undefined && STARTS_A_PROGRAM.test(name)) check(node, first);
    } else if (ts.isPropertyAssignment(node)) {
      const name = propertyName(node.name);
      if (name !== null && PROGRAM_PROPERTIES.has(name)) check(node, node.initializer);
    } else if (ts.isShorthandPropertyAssignment(node)) {
      if (PROGRAM_PROPERTIES.has(node.name.text)) check(node, node.name);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:[cm]?ts|tsx|[cm]?js)$/.test(entry.name) && !entry.name.endsWith(".d.ts")
      ? [path]
      : [];
  });
}

/**
 * Reading and parsing every source file (some 350, 9 MB) with TypeScript's parser takes about
 * 1.3 s on a fast Linux machine with nothing else running; on a Windows PC running the whole
 * suite, with each file read also scanned by its antivirus, it took over the 5 s default.
 */
const WHOLE_TREE_MS = 60_000;

describe("Windows' own programs", () => {
  it("are never started by a bare name anywhere in src/", { timeout: WHOLE_TREE_MS }, () => {
    const files = sourceFiles(SRC);
    // The walk really reads the tree (a wrong root would pass on nothing).
    expect(files.length).toBeGreaterThan(200);
    const hits = files.flatMap((file) =>
      bareWindowsProgramsIn(relative(join(SRC, ".."), file), readFileSync(file, "utf8")),
    );
    expect(hits.map((hit) => `${hit.file}:${hit.line}: ${hit.why}\n    ${hit.code}`)).toEqual([]);
  });

  it("are caught in every form they have been started in, and only there", () => {
    const flagged = (code: string): number => bareWindowsProgramsIn("probe.ts", code).length;
    for (const bad of [
      'spawn("powershell.exe", ["-NoProfile"]);',
      'execFileSync("WHOAMI.EXE", ["/user"]);',
      'await this.execFileFn("powershell.exe", []);',
      'await env.runCommand("powershell.exe", [], 15_000);',
      'await execFileAsync("schtasks.exe", ["/Delete"]);',
      'await runFile("netsh", ["advfirewall"]);',
      'const probe = isWin ? "where" : "which"; execFile(probe, [program], cb);',
      'const psBin = ok ? full : has("powershell.exe") ? "powershell.exe" : null; runSync(psBin, []);',
      'async function f(program = "tasklist") { await run(program, []); }',
      'new PersistentWinWorker({ command: "powershell.exe", args });',
      'const spec = { program: "fsutil.exe", args: [] };',
      'const plan = { bin: "powershell.exe", args: [] };',
      'const program = "fsutil.exe"; const spec = { program, args: [] };',
      'spawn(file, args, { shell: "powershell.exe" });',
      'const step = { cmd: "cmd.exe", preArgs: ["/c"] };',
      "await run(`taskkill`, ['/pid', '1']);",
      'exec("taskkill /pid 1 /T /F");',
      'spawn("C:\\\\Windows\\\\System32\\\\cmd.exe", []);',
      'spawn("c:/windows/system32/whoami.exe", []);',
      'spawn("nvidia-smi", ["--query-gpu=name"]);',
      'async function f(command = "nvidia-smi") { await run(command, []); }',
    ]) {
      expect(flagged(bad), bad).toBe(1);
    }
    for (const fine of [
      'spawn(windowsSystemProgram("powershell.exe", env), ["-NoProfile"]);',
      'const { cmd } = windowsShellPrograms(env); spawn(cmd, ["/d"]);',
      'const SHELLS = new Set(["cmd", "powershell", "pwsh"]);',
      'isTerminalApp("powershell.exe");',
      'const notes = { installInstructions: ["schtasks.exe /Run /TN AstraNaviDaemon"] };',
      'const req = { platform: "win32", programs: ["powershell.exe"] };',
      'spawn("bash", ["-c", "where"]);',
      'spawn("git", ["status"]);',
      'const smi = nvidiaSmiProgram(); if (smi) await run(smi, ["--query-gpu=name"]);',
      'const n = truncate("cmd"); prune("reg");',
      'const app = { app: "powershell.exe", title: "Windows PowerShell" };',
      "spawn(file, args, { shell: false, windowsHide: true });",
      'const step = { cmd: "py", preArgs: ["-3"] };',
      '// spawn("powershell.exe")',
      'const text = "spawn(\\"powershell.exe\\")";',
    ]) {
      expect(flagged(fine), fine).toBe(0);
    }
  });
});
