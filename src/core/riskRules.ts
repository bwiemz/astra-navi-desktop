import { readdir, readlink, stat } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, parse, posix, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalNameSync,
  isNetworkPath,
  isSameOrInsideName,
  leadsToAnotherMachineSync,
  linkAnswerOnce,
  nativeName,
  NODE_PATH_HOST,
  realpathOnce,
  refusalKey,
  trueNameOnce,
  type PathHost,
} from "./pathIdentity.ts";
import {
  GitAreaCheck,
  gitHooksIn,
  gitRepositoryRunsPrograms,
  isGitControlPath,
  isSensitiveGitSetting,
} from "./gitRepoSafety.ts";
import { scanShell, type ShellWord } from "./shellWords.ts";
import {
  extractCodeRunTestsArgs,
  HOST_TEST_EXECUTION_NOTICE,
  isCodeRunTestsToolName,
  previewTestCommand,
} from "./ideBridge.ts";
import type { PolicyContext, RequestSummary } from "./permissions.ts";
import { normalizeFileUriCandidate } from "./privacyDefaults.ts";
import { analyzeCommandSnapshotTargets, hasShellExpansion } from "./shellSnapshotTargets.ts";
import { scrubCredentialTokens } from "./supportBundle.ts";

export { hasShellExpansion };

/**
 * What makes a thing she might touch risky: a path where passwords, keys or sign-in
 * data are kept, a shell command that reaches such a place or cannot be read, a web
 * address that points back at this computer or network. `permissions.ts` turns these
 * into allow or ask; nothing here decides.
 */

/** Places that hold passwords, keys, tokens, messages or browser sessions. Touching them always asks. */
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.(aws|azure|kube)(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.claude(\/|$)/,
  /(^|\/)\.config\/(anthropic|gh|gcloud|rclone|fish|discord|Signal|Element|Slack|telegram-desktop|1Password|Bitwarden|keepassxc)(\/|$)/i,
  /(^|\/)\.password-store(\/|$)/,
  /(^|\/)\.config\/(git\/credentials|sops|kwalletrc)(\/|$)/,
  /(^|\/)\.local\/share\/(keyrings|kwalletd|fish|TelegramDesktop)(\/|$)/,
  /(^|\/)\.(mozilla|librewolf|thunderbird|zen)(\/|$)/,
  /(^|\/)\.var\/app(\/|$)/,
  /(^|\/)\.config\/(google-chrome|chromium|BraveSoftware|vivaldi|microsoft-edge|opera)[^/]*(\/|$)/i,
  /(^|\/)\.(netrc|git-credentials|pgpass|npmrc|pypirc)$/,
  // Token files written by CLIs at sign-in (Vault, Terraform, Cargo, RubyGems, hub).
  /(^|\/)\.(vault-token|terraformrc)$/,
  /(^|\/)\.(terraform\.d\/credentials\.tfrc\.json|cargo\/credentials(\.toml)?|gem\/credentials|config\/hub)$/,
  /(^|\/)\.(bash|zsh|python|node_repl|psql|mysql|sqlite)_history$/,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /\.(pem|key|p12|pfx|kdbx)$/i,
  /^\/(?:private\/)?etc\/(shadow|gshadow|sudoers|master\.passwd)(\b|\.d\/)/,
  // Nearly everything under /proc describes running programs, their environment included.
  /^\/proc\/(?!(?:cpuinfo|meminfo|version|uptime|loadavg|stat|mounts|partitions|swaps)$)/,
  // Shell and login files often hold `export TOKEN=...` lines.
  /(^|\/)\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|xprofile|pam_environment)$/,
  /(^|\/)\.gitconfig$/,
  /(^|\/)\.config\/(git\/config|environment\.d)(\/|$)/,
  /^\/run\/user\/\d+(\/|$)/,
  /(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i,
  // Her own settings, memory and records. If she could rewrite these unasked she could
  // give herself permissions, and the settings can hold a search key.
  /(^|\/)\.local\/share\/(?:astra-navi|ai-chan)(\/|$)/,
  /(^|\/)AppData\/(?:Local|Roaming)\/(?:astra-navi|ai-chan)(\/|$)/i,
  // macOS Keychain, iMessage, and browser profile stores.
  /(^|\/)Library\/Keychains(\/|$)/i,
  /^\/private\/var\/db\/SystemKeychain(\/|$)/i,
  /(^|\/)Library\/Messages(\/|$)/i,
  /(^|\/)Library\/Application Support\/(?:Google\/Chrome|Chromium|Microsoft Edge|BraveSoftware\/Brave-Browser|Vivaldi|com\.operasoftware\.Opera|Firefox)(\/|$)/i,
  // Windows Credentials, Vault, DPAPI Protect, OpenSSH, and browser profile stores.
  /(^|\/)AppData\/(?:Local|Roaming)\/Microsoft\/(?:Credentials|Vault|Protect)(\/|$)/i,
  /(^|\/)ProgramData\/Microsoft\/(?:Credentials|Vault)(\/|$)/i,
  /(^|\/)ProgramData\/ssh(\/|$)/i,
  /(^|\/)AppData\/(?:Local|Roaming)\/(?:Google\/Chrome|Chromium|Microsoft\/Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)(\/|$)/i,
  /(^|\/)AppData\/Roaming\/Mozilla\/Firefox(\/|$)/i,
  /(^|\/)(?:Google\/Chrome|Chromium|Microsoft(?:\/| )Edge|BraveSoftware\/Brave-Browser|Vivaldi|Opera Software)\/(?:User Data\/)?(?:Default|Profile \d+|Guest Profile|System Profile)\/Login Data(?:\s+For\s+Account)?(?:-journal|-wal|-shm)?$/i,
  // Anything placed here runs by itself at login or when a menu entry is clicked.
  /(^|\/)\.config\/(autostart|systemd)(\/|$)/,
  /(^|\/)\.local\/share\/applications(\/|$)/,
  /^\/(?:private\/)?etc\/(?:systemd\/system|xdg\/autostart)(\/|$)/,
  /(^|\/)Library\/Launch(?:Agents|Daemons)(\/|$)/i,
  /(^|\/)Start Menu\/Programs\/Startup(\/|$)/i,
];

const CASE_INSENSITIVE_SENSITIVE_PATTERNS: readonly RegExp[] = SENSITIVE_PATTERNS.map((pattern) =>
  pattern.ignoreCase ? pattern : new RegExp(pattern.source, `${pattern.flags}i`),
);

const STARTUP_PERSISTENCE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.config\/(autostart|systemd)(\/|$)/i,
  /(^|\/)\.local\/share\/applications(\/|$)/i,
  /^\/(?:private\/)?etc\/(?:systemd|xdg\/autostart)(\/|$)/i,
  /(^|\/)Library\/Launch(?:Agents|Daemons)(\/|$)/i,
  /(^|\/)Start Menu\/Programs\/Startup(\/|$)/i,
];

export const SENSITIVE_REASON =
  "This touches a place where passwords, keys or sign-in data are kept.";
export const BROAD_REASON =
  "This reaches across folders where passwords, keys or sign-in data are kept.";
export const OWN_CLI_REASON =
  "This runs, or looks like it runs, her own command-line program (astra) or her own code, which can change her settings, her keys and which skills she trusts. Allow it only if you asked for it.";
export const OWN_CLI_UNKNOWN_REASON =
  "This command only works out which program it runs as it runs (from a variable, a substitution, a wildcard, eval or source), so it could be her own command-line program (astra), which can change her settings, her keys and which skills she trusts. Allow it only if you asked for it.";
export const GIT_CONTROL_REASON =
  "This changes git's own files (under .git, a .git file, .gitmodules or .gitattributes) or git's settings. What is written there can make git run a program the next time it is used in that folder, so allow it only if you asked for it.";

/** Why a git command that only looks is asked about all the same. */
export function gitProgramReason(found: string): string {
  return `This folder's git settings make git run a program (${found}), so this git command would run it too. Allow it only if you trust where this repository came from.`;
}

/** Her own command-line program, by the name it is installed under. */
const OWN_CLI_NAME = /^astra(?:\.(?:cmd|exe|ps1))?$/i;
/** The entry file of that program, wherever a copy of it is. */
const OWN_CLI_ENTRY_NAME = /(?:^|[\\/])cli[\\/]index\.[cm]?[jt]s$/i;
/** This install: her code is under it. */
const OWN_INSTALL_ROOT = resolve(import.meta.dirname, "..", "..");
/**
 * A Windows network or device path by its spelling (`\\host\share`, `//host/share`,
 * `\\?\...`, `\??\...`, the drive the home share is mapped to; see `isNetworkPath`). Looking
 * one up on disk would reach out to that machine (and offer it the account's sign-in), so it
 * is never looked up while a command is judged; `leadsToAnotherMachineSync` also follows
 * links to one. On other systems `//` is a local folder.
 */
function isWindowsNetworkPath(path: string): boolean {
  return isNetworkPath(path);
}

/** Bash's `$'...'` quoting, as the shell reads it (`$'as\x74ra'` is `astra`). */
function decodeAnsiCQuoting(command: string): string {
  const named: Record<string, string> = {
    a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  }; // prettier-ignore
  return command
    .replace(/\$'((?:[^'\\]|\\.)*)'/gs, (_all, body: string) =>
      body.replace(
        /\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c.|.)/gs,
        (_esc, code: string) => {
          const head = code[0] ?? "";
          if (head === "x" || head === "u" || head === "U") {
            return String.fromCodePoint(Number.parseInt(code.slice(1), 16) % 0x110000);
          }
          if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8) & 0xff);
          if (head === "c") return "";
          return named[code] ?? code;
        },
      ),
    )
    .replace(/\$"/g, '"');
}

/**
 * What `runsOwnCli` found: her program itself, only a path into her code, or a program whose
 * name is only known as the command runs (so it may be hers).
 */
export type OwnCodeHit = "program" | "code" | "unknown";

/** Shell words that run text as commands, or change which program a name runs. */
const RUNS_TEXT_AS_CODE = new Set([
  "eval", "source", ".", "trap", "alias", "hash", "enable", "mapfile", "readarray", "compgen",
  "complete", "bind", "fc",
]); // prettier-ignore
/** Commands that set variables from their arguments (`export PATH=...`). */
const SETS_VARIABLES = new Set(["export", "declare", "typeset", "local", "readonly", "env", "set"]);
const PATH_VARIABLE = /^PATH\+?=/s;
const CDPATH_VARIABLE = /^CDPATH\+?=/s;
/** Variables whose value runs code by itself or decides what a program loads. */
const CODE_VARIABLE =
  /^(?:BASH_ENV|ENV|PS[0-4]|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|EXECIGNORE|PATHEXT|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|BASH_FUNC_[^=]*)\+?=/s;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/s;
/** A word the shell or a wrapper could only work out as it runs, judged by its text alone. */
const LOOKS_DYNAMIC = /[$`*?[{%]|^~[^/\\]/;

/**
 * The commands a line runs, whatever wraps them, with what is known about each: the program
 * word of every simple command (also inside substitutions, `bash -c` scripts, and behind
 * `sudo`, `env`, `xargs`, `find -exec` and the like), and the folders they may run from.
 */
interface LineAnalysis {
  commandWords: ShellWord[];
  otherWords: ShellWord[];
  cwds: Set<string>;
  cwdUnknown: boolean;
  pathChanged: boolean;
  unknown: boolean;
  /** Every script the line runs: the line itself, and those it hands a shell (`cmd /c "..."`). */
  scripts: string[];
  /** On Windows, the lines cmd.exe reads: the line itself, and each one handed to `cmd /c`. */
  cmdScripts: string[];
}

/**
 * `word` taken from the folder `base` the way the system will take it: put after `base` as
 * written, so that `link/..` goes where the link leads, not where the text suggests.
 */
function asWritten(base: string, word: string): string {
  if (paths().isAbsolute(word) || isWindowsNetworkPath(word)) return word;
  return `${base.replace(/(?<![\\/])[\\/]+$/, "")}${paths().sep}${word}`;
}

/** Path rules of the system the command runs on (Windows paths on Windows). */
function paths(): typeof posix {
  return process.platform === "win32" ? win32 : posix;
}

function analyseLine(command: string, workspace: string): LineAnalysis {
  const windows = process.platform === "win32";
  const result: LineAnalysis = {
    commandWords: [],
    otherWords: [],
    cwds: new Set([paths().resolve(workspace)]),
    cwdUnknown: false,
    pathChanged: false,
    unknown: false,
    scripts: [],
    cmdScripts: [command],
  };
  const noteVariable = (text: string): void => {
    if (PATH_VARIABLE.test(text)) result.pathChanged = true;
    else if (CDPATH_VARIABLE.test(text)) result.cwdUnknown = true;
    else if (CODE_VARIABLE.test(text)) result.unknown = true;
  };
  const moveTo = (args: readonly ShellWord[]): void => {
    let physical = false;
    let target: ShellWord | undefined;
    for (const [index, arg] of args.entries()) {
      if (arg.text === "--") {
        target = args[index + 1];
        break;
      }
      if (arg.text !== "-" && /^-[LPe@]+$/.test(arg.text)) {
        if (arg.text.includes("P")) physical = true;
        continue;
      }
      target = arg;
      break;
    }
    if (target === undefined) {
      result.cwds.add(homedir());
      return;
    }
    const text = target.text;
    if (target.dynamic || text === "-" || (text.startsWith("~") && !/^~(?:[\\/]|$)/.test(text))) {
      result.cwdUnknown = true;
      return;
    }
    const expanded = expandHome(text, homedir());
    // A folder on another machine is never looked up, so what runs there is not known.
    if (isWindowsNetworkPath(expanded)) {
      result.cwdUnknown = true;
      return;
    }
    for (const cwd of [...result.cwds]) {
      result.cwds.add(physical ? asWritten(cwd, expanded) : paths().resolve(cwd, expanded));
    }
    const cdpath = process.env["CDPATH"];
    if (cdpath && !paths().isAbsolute(expanded) && !/^\.\.?(?:[\\/]|$)/.test(expanded)) {
      for (const base of cdpath.split(windows ? ";" : ":")) {
        if (base) result.cwds.add(paths().resolve(base, expanded));
      }
    }
    if (result.cwds.size > 32) result.cwdUnknown = true;
  };
  /** A shell started without a script to run reads one from its input (or a file). */
  const shellReadsHiddenCode = (list: readonly ShellWord[]): boolean => {
    const args = list.slice(1);
    let i = 0;
    for (; i < args.length; i += 1) {
      const text = args[i]?.text ?? "";
      if (text === "--") {
        i += 1;
        break;
      }
      if (/^[-+][oO]$/.test(text) || text === "--rcfile" || text === "--init-file") {
        i += 1;
        continue;
      }
      if (/^-[A-Za-z]*s/.test(text)) return true;
      if (!/^[-+]/.test(text)) break;
    }
    const script = args[i];
    if (script === undefined) {
      return !args.some((arg) => arg.text === "--version" || arg.text === "--help");
    }
    return script.dynamic;
  };

  const pending = [command];
  for (let n = 0; n < pending.length; n += 1) {
    if (n >= 16) {
      result.unknown = true;
      break;
    }
    const scan = scanShell(pending[n] ?? "", windows);
    if (scan.unmodelled) result.unknown = true;
    result.otherWords.push(...scan.words);
    for (const simple of scan.commands) {
      for (const assignment of simple.assignments) noteVariable(assignment.text);
      if (simple.words.length === 0) continue;
      const known = new Map<ShellToken, ShellWord>();
      let list: ShellToken[] = simple.words.map((word) => {
        const token = { value: word.text, wasQuoted: false };
        known.set(token, word);
        return token;
      });
      const wordOf = (token: ShellToken): ShellWord =>
        known.get(token) ?? { text: token.value, dynamic: LOOKS_DYNAMIC.test(token.value) };
      // Each wrapper in turn (`sudo env nice ./x`), down to the program it runs.
      const queue: ShellToken[][] = [list];
      for (let step = 0; step < queue.length && step < 32; step += 1) {
        list = queue[step] ?? [];
        const first = list[0];
        if (!first) continue;
        const word = wordOf(first);
        const args = list.slice(1).map(wordOf);
        result.commandWords.push(word);
        if (word.dynamic) {
          result.unknown = true;
          continue;
        }
        const name = word.text
          .replace(/^.*[\\/]/, "")
          .toLowerCase()
          .replace(/\.exe$/, "");
        if (RUNS_TEXT_AS_CODE.has(name)) result.unknown = true;
        if (SETS_VARIABLES.has(name)) for (const arg of args) noteVariable(arg.text);
        if (name === "cd" || name === "pushd") moveTo(args);
        if (name === "popd") result.cwdUnknown = true;
        // On Windows `cmd /c ...` (also /k, /r, after /d /s /q /v:on and the like) runs the
        // rest of its words as a line of its own.
        if (windows && name === "cmd") {
          const at = args.findIndex((arg) => /^\/[ckr]$/i.test(arg.text));
          if (at !== -1) {
            const rest = args.slice(at + 1);
            if (rest.some((arg) => arg.dynamic)) result.unknown = true;
            const script = rest.map((arg) => arg.text).join(" ");
            pending.push(script);
            result.cmdScripts.push(script);
          } else if (!args.some((arg) => /^\/\?$/.test(arg.text))) {
            // A cmd.exe started without a line to run reads one from its input.
            result.unknown = true;
          }
          continue;
        }
        if (SHELL_INTERPRETER_CMDS.has(name)) {
          const script = extractShellInterpreterScript(name, list);
          if (script !== null) {
            const scriptToken = list.find((token) => token.value === script);
            if (scriptToken && wordOf(scriptToken).dynamic) result.unknown = true;
            pending.push(script);
          } else if (shellReadsHiddenCode([word, ...args])) {
            result.unknown = true;
          }
          continue;
        }
        if (name === "find") {
          for (let i = 1; i < list.length; i += 1) {
            if (!/^-(?:exec|execdir|ok|okdir)$/i.test(list[i]?.value ?? "")) continue;
            let end = i + 1;
            while (end < list.length && list[end]?.value !== ";" && list[end]?.value !== "+") {
              end += 1;
            }
            queue.push(list.slice(i + 1, end));
            i = end;
          }
          continue;
        }
        const spec = WRAPPER_SPECS.get(name);
        if (!spec) continue;
        const parsed = parseWrapperInvocation(spec, list);
        if (parsed.kind === "env_split") {
          queue.push([
            { value: "env", wasQuoted: false },
            ...parseShellTokens(parsed.splitStr),
            ...parsed.trailing,
          ]);
        } else if (parsed.kind === "script" || parsed.kind === "script_and_tokens") {
          pending.push(parsed.scriptStr);
        } else if (parsed.kind === "tokens") {
          if (parsed.stoppedEarly) {
            // The program could not be made out: any word worked out as it runs may be it.
            if (args.some((arg) => arg.dynamic && !ENV_ASSIGNMENT.test(arg.text))) {
              result.unknown = true;
            }
            for (const token of list.slice(1)) {
              const subVerb = token.value.replace(/^.*[\\/]/, "").toLowerCase();
              if (WRAPPER_SPECS.has(subVerb) || SHELL_INTERPRETER_CMDS.has(subVerb)) {
                queue.push(list.slice(list.indexOf(token)));
                break;
              }
            }
          } else if (parsed.remaining.length > 0) {
            for (const token of list.slice(1, list.length - parsed.remaining.length)) {
              if (name === "env" || name === "sudo") noteVariable(token.value);
            }
            queue.push(parsed.remaining);
          }
        }
      }
    }
  }
  result.scripts = pending;
  return result;
}

/** Her command-line program's files, by device and inode: a hard link to one is one too. */
async function launcherIdentities(
  dirs: readonly string[],
  namesIn: (dir: string) => Promise<readonly string[]>,
): Promise<Set<string>> {
  const ids = new Set<string>();
  const add = async (file: string): Promise<void> => {
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.ino !== 0) ids.add(`${info.dev}:${info.ino}`);
  };
  await add(paths().join(OWN_INSTALL_ROOT, "src", "cli", "index.ts"));
  for (const dir of dirs) {
    if (!paths().isAbsolute(dir) || leadsToAnotherMachineSync(dir)) continue;
    for (const name of await namesIn(dir)) {
      const file = paths().join(dir, name);
      if (OWN_CLI_NAME.test(name) && !leadsToAnotherMachineSync(file)) await add(file);
    }
  }
  return ids;
}

/**
 * "program" when some program the line runs is really her command-line program: its real
 * path (links followed, bare names looked up on the search path the way the shell does,
 * relative paths from every folder a `cd` in the line may have moved to) is named `astra`,
 * is her CLI's entry file or the same file as one of her launchers, or (for a program
 * word) lies in her install outside its node_modules. "unknown" when some program word can
 * only be known as the line runs. Network paths are never looked up.
 */
async function ownCliByWhereItRuns(
  command: string,
  workspace: string,
): Promise<"program" | "unknown" | null> {
  const windows = process.platform === "win32";
  const line = analyseLine(command, workspace);
  const fold = (name: string): string =>
    windows || process.platform === "darwin" ? name.toLowerCase() : name;
  const searchPath = (process.env["PATH"] ?? "").split(windows ? ";" : ":");
  if (windows) searchPath.unshift(".");
  const extensions = windows
    ? (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [];
  // Each folder is listed once for the whole line: for her launchers and for each program.
  const rawListings = new Map<string, Promise<readonly string[]>>();
  const namesIn = (dir: string): Promise<readonly string[]> => {
    let found = rawListings.get(dir);
    if (!found) {
      found = readdir(dir).catch(() => [] as string[]);
      rawListings.set(dir, found);
    }
    return found;
  };
  const launchers = await launcherIdentities(searchPath, namesIn);
  const listings = new Map<string, Promise<Set<string>>>();
  const listing = (dir: string): Promise<Set<string>> => {
    let found = listings.get(dir);
    if (!found) {
      found = namesIn(dir).then((names) => new Set(names.map(fold)));
      listings.set(dir, found);
    }
    return found;
  };
  const ownInstallModules = paths().join(OWN_INSTALL_ROOT, "node_modules");

  /**
   * True when `candidate` is hers; "unknown" when it is on another machine (or a link leads
   * there), which is never looked up: then only its name is known.
   */
  const isHers = async (candidate: string, programWord: boolean): Promise<boolean | "unknown"> => {
    const name = (path: string): string => path.replace(/^.*[\\/]/, "");
    if (leadsToAnotherMachineSync(candidate)) {
      const hers =
        OWN_CLI_NAME.test(name(candidate)) || OWN_CLI_NAME.test(name(await canonical(candidate)));
      return hers ? true : "unknown";
    }
    const real = await realpathOnce(candidate).catch(() => candidate);
    if (OWN_CLI_NAME.test(name(real)) || OWN_CLI_ENTRY_NAME.test(real)) return true;
    if (programWord && isInside(real, OWN_INSTALL_ROOT) && !isInside(real, ownInstallModules)) {
      return true;
    }
    if (launchers.size === 0) return false;
    const info = await stat(real).catch(() => null);
    return info !== null && info.ino !== 0 && launchers.has(`${info.dev}:${info.ino}`);
  };
  /** Where a word naming a file may be, and whether some of it cannot be known. */
  const placesOf = (text: string): { places: string[]; unknown: boolean } => {
    const expanded = expandHome(text, homedir());
    if (paths().isAbsolute(expanded) || isWindowsNetworkPath(expanded)) {
      return { places: [expanded], unknown: isWindowsNetworkPath(expanded) };
    }
    return {
      places: [...line.cwds].map((cwd) => asWritten(cwd, expanded)),
      unknown: line.cwdUnknown,
    };
  };
  /** Where the shell may find a bare program name on the search path. */
  const onSearchPath = async (name: string): Promise<{ places: string[]; unknown: boolean }> => {
    if (line.pathChanged) return { places: [], unknown: true };
    const names = [name, ...extensions.map((ext) => `${name}${ext}`)];
    const places: string[] = [];
    let unreadable = false;
    for (const entry of searchPath) {
      const dirs =
        entry !== "" && paths().isAbsolute(entry)
          ? [entry]
          : line.cwdUnknown
            ? []
            : [...line.cwds].map((cwd) => paths().resolve(cwd, entry || "."));
      if (dirs.length === 0) unreadable = true;
      for (const dir of dirs) {
        if (leadsToAnotherMachineSync(dir)) {
          unreadable = true;
          continue;
        }
        const present = await listing(dir);
        for (const candidate of names) {
          if (present.has(fold(candidate))) places.push(paths().join(dir, candidate));
        }
      }
    }
    return { places, unknown: unreadable && places.length === 0 };
  };
  const pathLike = (text: string): boolean => (windows ? /[\\/]/.test(text) : text.includes("/"));

  let unknown = line.unknown;
  for (const word of line.commandWords) {
    if (word.dynamic) {
      unknown = true;
      continue;
    }
    if (word.text === "") continue;
    const where = pathLike(word.text) ? placesOf(word.text) : await onSearchPath(word.text);
    for (const place of where.places) {
      const hit = await isHers(place, true);
      if (hit === true) return "program";
      // A program on another machine is not looked at: it may be hers.
      if (hit === "unknown") unknown = true;
    }
    if (where.unknown) unknown = true;
  }
  for (const word of line.otherWords) {
    const text = word.text;
    if (word.dynamic || text === "" || text.startsWith("-") || text.includes("=")) continue;
    if (pathLike(text)) {
      for (const place of placesOf(text).places) {
        if ((await isHers(place, false)) === true) return "program";
      }
    } else if (/^[\w.+-]{1,128}$/.test(text)) {
      for (const place of (await onSearchPath(text)).places) {
        if ((await isHers(place, false)) === true) return "program";
      }
    }
  }
  return unknown ? "unknown" : null;
}

/**
 * Whether a command runs her own command-line program or her own code. "program": `astra` by
 * name or path, however it is quoted or wrapped (`script -c`, `env -u`, `bash -c`, `npx`,
 * `$'...'`), a `cli/index` entry file wherever it is or whatever links to it, or any program
 * whose real path is hers (a link or second name for her launcher, found by path, on the
 * search path or after a `cd`; see `ownCliByWhereItRuns`). "code": a file of this install
 * named in the command, by whatever program. "unknown": a program word the shell only works
 * out as it runs (a variable, a substitution, a wildcard, braces, `eval`, `source`, a shell
 * reading its script from input, a changed `PATH`), which may be hers. It fails closed:
 * another program's `cli/index.ts` is taken for hers. She does not work her own controls,
 * so such a command is put to the user and never let through on an earlier yes. A file of
 * hers named only inside a script she wrote is not seen here; that command is still asked
 * about, as every command that is not read-only is.
 */
export async function runsOwnCli(command: string, workspace: string): Promise<OwnCodeHit | null> {
  const words = new Set<string>();
  // As the shell reads it: quotes and backslashes join the pieces of a word (`a"st"ra`, `as\tra`).
  const texts = [command, decodeAnsiCQuoting(command)].flatMap((text) => [
    text,
    text.replace(/["'`]/g, ""),
    text.replace(/["'`\\]/g, ""),
  ]);
  for (const text of texts) {
    for (const word of text.split(/[\s;|&<>()=,]+/)) if (word) words.add(word);
  }
  for (const tokens of extractUnwrappedTokenLists(command)) {
    for (const t of tokens) if (t.value) words.add(t.value);
  }
  const base = (word: string): string => word.replace(/^.*[\\/]/, "");
  if ([...words].some((w) => OWN_CLI_NAME.test(base(w)) || OWN_CLI_ENTRY_NAME.test(w))) {
    return "program";
  }
  let code = false;
  // Her code named by its full path anywhere in the command, spaces in the path included
  // (`node -e "import('/path/to/her/src/core/...')"`).
  if (texts.some((text) => text.includes(`${OWN_INSTALL_ROOT}${sep}`))) code = true;
  for (const word of words) {
    if (!/[\\/]/.test(word)) continue;
    const where = asWritten(workspace, expandHome(word, homedir()));
    const real = leadsToAnotherMachineSync(where)
      ? await canonical(where)
      : await realpathOnce(where).catch(() => where);
    if (OWN_CLI_ENTRY_NAME.test(real)) return "program";
    if (isInside(real, OWN_INSTALL_ROOT) || isInside(where, OWN_INSTALL_ROOT)) code = true;
  }
  const where = await ownCliByWhereItRuns(command, workspace);
  if (where === "program") return "program";
  return code ? "code" : where;
}

export function safePercentDecode(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|[\\/]|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

export function decodeFileUriInput(raw: string): string {
  const trimmed = raw.trim();
  const normalizedFileUri = normalizeFileUriCandidate(trimmed);
  let candidate = normalizedFileUri ?? trimmed;
  if (!FILE_URI_PREFIX_RE.test(candidate)) {
    if (!/^file%3a/i.test(candidate)) return raw;
    candidate = safePercentDecode(candidate);
    if (!FILE_URI_PREFIX_RE.test(candidate)) return raw;
  }
  let decodedPath: string;
  const afterScheme = candidate.slice(5);
  if (/^\/\/(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^\/\/(?:~|%7e)/i, "")}`;
  } else if (/^(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^(?:~|%7e)/i, "")}`;
  } else {
    try {
      // As the system it runs on reads it: on Windows `file://host/share` is `\\host\share`.
      decodedPath = fileURLToPath(candidate, { windows: process.platform === "win32" });
    } catch {
      try {
        const parsed = new URL(candidate);
        const host = safePercentDecode(parsed.hostname || "");
        if (host === "~") {
          const p = parsed.pathname === "/" && !/\/$/.test(candidate) ? "" : parsed.pathname;
          decodedPath = `~${p}`;
        } else {
          decodedPath =
            parsed.pathname || candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
        }
      } catch {
        decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
      }
    }
  }
  let decoded = safePercentDecode(decodedPath);
  const slashNorm = decoded.replace(/\\/g, "/");
  if (/^\/+~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
  } else if (/^~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm;
  } else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  return decoded;
}

function canonicalSync(path: string, host: PathHost = NODE_PATH_HOST): string {
  return canonicalNameSync(decodeFileUriInput(path).replace(/\\/g, "/"), host);
}

/** The name a path is matched under by a rule that refuses or asks; see `refusalKey`. */
function normalizeComparePath(path: string, host: PathHost = NODE_PATH_HOST): string {
  return refusalKey(canonicalSync(path, host), host);
}

function hasWindowsPathSyntax(candidate: string): boolean {
  return (
    process.platform === "win32" ||
    candidate.includes("\\") ||
    /^(?:[a-zA-Z]:(?:[/\\]|[^/\s:]|$)|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}|env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\b))/i.test(
      candidate.trim(),
    )
  );
}

/** Writes a leading home variable (`%USERPROFILE%`, `$env:APPDATA`, POSIX `$HOME`, …) as `~`-relative. */
export function expandWindowsEnvPathPrefix(raw: string): string {
  return raw
    .replace(/^\$(?:HOME|\{HOME\})(?=[\\/]|$)/, "~")
    .replace(/^(?:%LOCALAPPDATA%|\$(?:env:LOCALAPPDATA|\{env:LOCALAPPDATA\}))(?=[\\/]|$)/i, "~/AppData/Local")
    .replace(/^(?:%APPDATA%|\$(?:env:APPDATA|\{env:APPDATA\}))(?=[\\/]|$)/i, "~/AppData/Roaming")
    .replace(/^(?:%USERPROFILE%|\$(?:env:USERPROFILE|\{env:USERPROFILE\}))(?=[\\/]|$)/i, "~")
    .replace(/^(?:%PROGRAMDATA%|\$(?:env:PROGRAMDATA|\{env:PROGRAMDATA\}))(?=[\\/]|$)/i, "/ProgramData")
    .replace(
      /^(?:%WINDIR%|%SYSTEMROOT%|\$(?:env:WINDIR|env:SYSTEMROOT|\{env:WINDIR\}|\{env:SYSTEMROOT\}))(?=[\\/]|$)/i,
      "/Windows",
    );
}

function normalizeWindowsEnvAndPrefixes(raw: string): string {
  let out = raw.trim();
  // Strip Windows extended-length device prefixes (`\\?\`, `\\.\`, `\\?\UNC\`).
  if (/^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i.test(out)) {
    out = `//${out.slice(8)}`;
  } else if (/^(?:\\\\[?.]\\|\/\/[?.]\/)/.test(out)) {
    out = out.slice(4);
  }
  out = out.replace(/\\/g, "/");
  // Normalize common Windows user/system environment variables so cross-OS tests and Windows paths match.
  out = expandWindowsEnvPathPrefix(out);
  // Collapse duplicate slashes (while keeping a single leading `/` or `~/`).
  out = out.replace(/\/{2,}/g, "/");
  return out;
}

function normalizeForSensitiveMatch(candidate: string): string {
  let normalized = normalizeWindowsEnvAndPrefixes(candidate)
    .replace(/^\/([a-zA-Z]:\/)/, "$1")
    .replace(/^[a-zA-Z]:(?=\/)/, "")
    .replace(/^[a-zA-Z]:(?=[^/~])/, "")
    .replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    normalized = normalized.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  if (normalized === "~") return "~";
  if (normalized.startsWith("~/")) {
    const rest = posix.normalize(normalized.slice(2));
    return rest === "." ? "~" : `~/${rest}`;
  }
  if (normalized.startsWith("//")) {
    return `/${posix.normalize(normalized.slice(1))}`;
  }
  if (normalized) {
    return posix.normalize(normalized);
  }
  return normalized;
}

export function isSensitivePath(path: string): boolean {
  const pctDecoded = safePercentDecode(path);
  const decoded = decodeFileUriInput(pctDecoded);
  const check = (candidate: string): boolean => {
    const normalized = normalizeForSensitiveMatch(candidate);
    const patterns = hasWindowsPathSyntax(candidate)
      ? CASE_INSENSITIVE_SENSITIVE_PATTERNS
      : SENSITIVE_PATTERNS;
    return patterns.some((pattern) => pattern.test(normalized));
  };
  if (check(path)) return true;
  if (pctDecoded !== path && check(pctDecoded)) return true;
  if (decoded !== path && decoded !== pctDecoded && check(decoded)) return true;
  for (const variant of [pctDecoded, decoded]) {
    if (variant !== path) {
      const winStripped = variant.replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1");
      if (winStripped !== variant && check(winStripped)) return true;
    }
  }
  return false;
}

/** True for OS startup/autostart persistence locations (Linux, macOS, Windows). */
export function isStartupPersistencePath(rawPath: string): boolean {
  const decoded = decodeFileUriInput(safePercentDecode(rawPath));
  const check = (candidate: string): boolean => {
    const normalized = normalizeForSensitiveMatch(candidate);
    return STARTUP_PERSISTENCE_PATTERNS.some((pattern) => pattern.test(normalized));
  };
  if (check(rawPath)) return true;
  if (decoded !== rawPath) {
    if (check(decoded)) return true;
    const winStripped = decoded.replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1");
    if (winStripped !== decoded && check(winStripped)) return true;
  }
  return false;
}

function compileStartupCheckGlobRegex(normalizedGlob: string, caseInsensitive: boolean): RegExp | null {
  if (!normalizedGlob) return null;
  let pattern = normalizedGlob;
  let dirWildcardSuffix = false;
  if (pattern.endsWith("/**") && pattern.length > 3) {
    pattern = pattern.slice(0, -3);
    dirWildcardSuffix = true;
  }
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const after = pattern[i + 2];
        if (after === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    }
  }
  if (dirWildcardSuffix) {
    regex += "(?:/.*)?";
  }
  regex += "$";
  return new RegExp(regex, caseInsensitive ? "i" : "");
}

/**
 * True if a capability-grant path glob targets or overlaps any OS startup/autostart folder
 * (including broad parent globs like `~/**`, `~/.config/**`, `~/Library/**`, or `/**`).
 */
export function globOverlapsStartupPersistence(
  rawGlob: string,
  options: { home?: string; workspace?: string } = {},
): boolean {
  if (isStartupPersistencePath(rawGlob)) return true;
  const decoded = decodeFileUriInput(safePercentDecode(rawGlob));
  const winNorm = normalizeWindowsEnvAndPrefixes(decoded).replace(/^\/([a-zA-Z]:\/)/, "$1");
  const homeRaw = options.home ?? homedir();
  const homeCanon = canonicalSync(homeRaw).replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  const expand = (val: string): string => {
    if (val === "~") return homeCanon;
    if (val.startsWith("~/")) return `${homeCanon === "/" ? "" : homeCanon}${val.slice(1)}`;
    return val;
  };
  let expanded = expand(winNorm);
  if (
    !expanded.startsWith("/") &&
    !/^[a-zA-Z]:\//.test(expanded) &&
    !expanded.startsWith("**") &&
    !expanded.startsWith("*")
  ) {
    const wsRaw = options.workspace ?? process.cwd();
    const wsCanon = canonicalSync(wsRaw).replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
    expanded = `${wsCanon === "/" ? "" : wsCanon}/${expanded}`;
  }
  const firstMeta = expanded.search(/[*?[\]{}]/);
  if (firstMeta > 0) {
    const staticPrefix = expanded.slice(0, firstMeta).replace(/(?<!\/)\/+$/, "");
    if (staticPrefix && isStartupPersistencePath(staticPrefix)) return true;
  }
  const caseInsensitive =
    process.platform === "win32" || hasWindowsPathSyntax(rawGlob) || hasWindowsPathSyntax(decoded);
  const compiled = compileStartupCheckGlobRegex(expanded, caseInsensitive);
  if (!compiled) return false;

  const sampleRoots = new Set<string>([homeCanon]);
  const userMatch = /^((?:[a-zA-Z]:)?\/(?:Users|home)\/[^/]+)(?:\/|$)/i.exec(expanded);
  if (userMatch?.[1]) {
    sampleRoots.add(userMatch[1]);
  }
  const driveMatch = /^([a-zA-Z]:)\//.exec(expanded);
  const drivePrefixes = driveMatch?.[1] ? ["", driveMatch[1]] : ["", "C:"];

  const samples: string[] = [
    "/Library/LaunchAgents/com.astranavi.test.plist",
    "/Library/LaunchDaemons/com.astranavi.test.plist",
    "/System/Library/LaunchAgents/com.astranavi.test.plist",
    "/System/Library/LaunchDaemons/com.astranavi.test.plist",
    "/etc/systemd/system/astranavi-test.service",
    "/etc/xdg/autostart/astranavi-test.desktop",
    "/private/etc/systemd/system/astranavi-test.service",
    "/private/etc/xdg/autostart/astranavi-test.desktop",
  ];
  for (const drv of drivePrefixes) {
    samples.push(`${drv}/ProgramData/Microsoft/Windows/Start Menu/Programs/Startup/test.lnk`);
  }
  for (const root of sampleRoots) {
    const base = root === "/" ? "" : root;
    samples.push(
      `${base}/.config/autostart/astranavi-test.desktop`,
      `${base}/.config/systemd/user/astranavi-test.service`,
      `${base}/.local/share/applications/astranavi-test.desktop`,
      `${base}/Library/LaunchAgents/com.astranavi.test.plist`,
      `${base}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/test.bat`,
    );
  }
  return samples.some((sample) => compiled.test(sample));
}

/** As `isSensitivePath`, and also true inside her own data folders, wherever those are. */
export function isPrivatePath(
  path: string,
  context: PolicyContext,
  host: PathHost = NODE_PATH_HOST,
): boolean {
  const pctDecoded = safePercentDecode(path);
  const decoded = decodeFileUriInput(pctDecoded);
  const slashNorm = normalizeWindowsEnvAndPrefixes(decoded);
  let winStripped = slashNorm.replace(/^\/([a-zA-Z]:\/)/, "$1").replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    winStripped = winStripped.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  } else if (/^[a-zA-Z]:~(?:\/|$)/.test(winStripped)) {
    // On Windows `b:~/x` is a path on drive B:, but the `~` means the home folder to whoever
    // wrote it, as it does elsewhere: it is judged as that too.
    if (isPrivatePath(winStripped.slice(2), context, host)) return true;
  }
  if (
    isSensitivePath(path) ||
    (pctDecoded !== path && isSensitivePath(pctDecoded)) ||
    (decoded !== path && isSensitivePath(decoded)) ||
    (slashNorm !== decoded && isSensitivePath(slashNorm)) ||
    (winStripped !== slashNorm && isSensitivePath(winStripped))
  ) {
    return true;
  }
  const expanded = expandHome(winStripped, context.home ?? homedir());
  const normalized = normalizeComparePath(expanded, host);
  const isWin = hasWindowsPathSyntax(path) || hasWindowsPathSyntax(decoded);
  return (context.privateDirs ?? []).some((dir) => {
    const folder = normalizeComparePath(dir, host);
    const strippedLen = folder.replace(/^[a-z]:(?=\/|$)/i, "").length;
    if (strippedLen <= 1) return false;
    if (isWin && /^[a-z]:\//i.test(normalized) && /^[a-z]:\//i.test(folder)) {
      const nLower = normalized.toLowerCase();
      const fLower = folder.toLowerCase();
      return nLower === fLower || nLower.startsWith(`${fLower}/`);
    }
    return normalized === folder || normalized.startsWith(`${folder}/`);
  });
}

/**
 * True for a folder so high up that searching it sweeps through private places too:
 * the home folder and everything above it, and the folders where apps keep their data.
 */
export function isBroadPath(path: string, home: string, host: PathHost = NODE_PATH_HOST): boolean {
  const normalized = normalizeComparePath(path, host);
  const homeDir = normalizeComparePath(home, host);
  const posixNorm = normalized.replace(/^[a-z]:(?=\/|$)/i, "") || "/";
  if (posixNorm === "/" || normalized === homeDir || homeDir.startsWith(`${normalized}/`))
    return true;
  return (
    [
      `${homeDir}/.config`,
      `${homeDir}/.local`,
      `${homeDir}/.local/share`,
      `${homeDir}/.var`,
    ].includes(normalized) ||
    ["/etc", "/private/etc", "/proc", "/root", "/var", "/private/var", "/run", "/run/user"].includes(
      posixNorm,
    )
  );
}

const DARWIN_ROOT_SYSTEM_SYMLINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

/**
 * True ONLY on macOS (`darwin`) for Apple's immutable SIP-protected root-level
 * system symlinks (`/var -> private/var`, `/tmp -> private/tmp`, `/etc -> private/etc`).
 * Verifies the live `readlink` target so user-created symlinks anywhere else are never exempted.
 */
export async function isDarwinRootSystemSymlink(candidatePath: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const expected = DARWIN_ROOT_SYSTEM_SYMLINKS[candidatePath];
  if (!expected) return false;
  const target = await readlink(candidatePath).catch(() => null);
  return target === expected || target === `/${expected}`;
}

function expandHome(path: string, home: string): string {
  let norm = path.replace(/\\/g, "/").replace(/^\/+(?=~(?:\/|$))/, "");
  if (process.platform !== "win32") {
    norm = norm.replace(/^[a-zA-Z]:(?=~(?:\/|$))/, "");
  }
  if (norm === "~") return home;
  if (norm.startsWith("~/")) {
    return join(home, norm.slice(2));
  }
  return path;
}

/**
 * Resolves symlinks in the deepest part of the path that exists, including dangling symlinks, so a link cannot dodge the rules.
 * Within one judgement each path is resolved once (see `withLinkMemo`).
 */
export function canonical(path: string): Promise<string> {
  return trueNameOnce(path, canonicalNow);
}

async function canonicalNow(path: string): Promise<string> {
  const withSystemSeparators = (name: string): string =>
    sep === "\\" ? name.replace(/\//g, "\\") : name;
  // A name on another machine is never looked up (see `isNetworkPath`): it is named by its
  // spelling alone, and so is a local name a link on the way turns into one.
  if (isWindowsNetworkPath(path)) {
    return withSystemSeparators(canonicalNameSync(path.replace(/\\/g, "/")));
  }
  const cleanRaw = path.replace(/\\/g, "/");
  const absInput = isAbsolute(cleanRaw) ? cleanRaw : resolve(path).replace(/\\/g, "/");
  if (leadsToAnotherMachineSync(absInput)) {
    return withSystemSeparators(canonicalNameSync(absInput));
  }
  try {
    return await realpathOnce(absInput);
  } catch {
    // Fall through to top-down symlink resolution for nonexistent or dangling targets.
  }

  let currentRoot = (parse(absInput).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string => {
    const joined = segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;
    return sep === "\\" ? joined.replace(/\//g, "\\") : joined;
  };

  const queue = absInput
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    // `lstat`, and `readlink` for a link, once per judgement for each name on the way.
    const answer = await linkAnswerOnce(candidate);
    if ("error" in answer) {
      const code = (answer.error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (answer.link) {
      hops += 1;
      if (hops > 64) {
        return candidate;
      }
      if (answer.target === null) return candidate;
      const rawTarget = answer.target;
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot = parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = targetRoot.replace(/\\/g, "/");
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  // A path that does not exist yet must still agree with one that does on every folder
  // they share, so the part that exists gets the system's own name (see pathIdentity.ts).
  const named = await nativeName(buildPath(resolvedSegs));
  return sep === "\\" ? named.replace(/\//g, "\\") : named;
}

export async function resolvePath(raw: string, context: PolicyContext): Promise<string> {
  const home = context.home ?? homedir();
  const decoded = decodeFileUriInput(raw);
  const expanded = expandHome(decoded, home);
  if (isWindowsNetworkPath(expanded) || isAbsolute(expanded)) {
    return canonical(expanded);
  }
  // Her folder on a share is kept as it is: resolving it as a local name would lose the share.
  const workspace = isWindowsNetworkPath(context.workspace)
    ? context.workspace
    : resolve(context.workspace);
  const resolvedWorkspace = await canonical(workspace);
  const base = resolvedWorkspace === "/" ? "" : resolvedWorkspace.replace(/(?<![/\\])[/\\]+$/, "");
  return canonical(`${base}/${expanded}`);
}

/** cmd.exe's own commands: it runs them itself and never looks one up as a file. */
const CMD_OWN_COMMANDS = new Set([
  "assoc", "break", "call", "cd", "chdir", "cls", "color", "copy", "date", "del", "dir", "echo",
  "endlocal", "erase", "exit", "for", "ftype", "goto", "if", "md", "mkdir", "mklink", "move",
  "path", "pause", "popd", "prompt", "pushd", "rd", "rem", "ren", "rename", "rmdir", "set",
  "setlocal", "shift", "start", "time", "title", "type", "ver", "verify", "vol",
]); // prettier-ignore

/** cmd.exe's own commands that run a program named further on in the line. */
const CMD_LAUNCHERS = new Set(["call", "start", "if", "for"]);

/** Why a line that runs a program through one of `CMD_LAUNCHERS` is asked about. */
export function cmdLauncherReason(launcher: string): string {
  return `On Windows, cmd.exe's "${launcher}" runs a program named further on in the line, and which file that is (one in the command's own folder, say) is not worked out here. Allow it only if you know what it runs.`;
}

/**
 * On Windows, the first of cmd.exe's `call`, `start`, `if` and `for` the line uses: each runs
 * a program named further on, past switches, a window title, a condition or a loop, which is
 * not followed here, so what runs is not known. Null when there is none, and elsewhere.
 */
export function cmdLauncherIn(command: string, context: PolicyContext): string | null {
  if (process.platform !== "win32") return null;
  for (const script of analyseLine(command, context.workspace).scripts) {
    for (const first of firstWordsOfCmdParts(script)) {
      if (CMD_LAUNCHERS.has(first)) return first;
    }
  }
  return null;
}

/** Added to the question about a line cmd.exe runs as more than one command. */
export const CMD_SEVERAL_COMMANDS_NOTE =
  "On Windows, cmd.exe runs this line as more than one command: a line break, or an & or | outside double quotes, ends a command there, and ' quotes nothing. So a yes is for this once and is not remembered for the chat.";

/**
 * On Windows, true when cmd.exe runs the line, or a line it hands `cmd /c`, as more than one
 * command: an `&`, `&&`, `|` or `||` outside double quotes and not made ordinary by `^`, or a
 * line break anywhere. A line that looks like one command to a POSIX reading can be several
 * here (`type 'notes.txt & echo pwned'`), so a yes to it is not remembered. False elsewhere.
 */
export function cmdRunsSeveralCommands(command: string, context: PolicyContext): boolean {
  if (process.platform !== "win32") return false;
  return analyseLine(command, context.workspace).cmdScripts.some(splitByCmd);
}

/** Whether cmd.exe splits `script` into more than one command (see `cmdRunsSeveralCommands`). */
function splitByCmd(script: string): boolean {
  let quoted = false;
  for (let i = 0; i < script.length; i += 1) {
    const char = script[i] ?? "";
    // A line break ends a command, inside double quotes too.
    if (char === "\n" || char === "\r") return true;
    if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === "^") {
      // `^` makes the next character ordinary; before a line break it joins two lines.
      const next = script[i + 1] ?? "";
      if (next === "\n" || next === "\r") return true;
      i += 1;
    } else if (!quoted && (char === "&" || char === "|")) {
      return true;
    }
  }
  return false;
}

/**
 * The first word of each part of a line as cmd.exe splits it (at `&`, `|`, `(` and `)` outside
 * double quotes, and after `do` and `else`), lower case, without the `@` that hides a command
 * from the echo: the words cmd.exe takes for commands. A POSIX reading takes `if` and `for`
 * for its own keywords and drops them.
 */
function firstWordsOfCmdParts(script: string): string[] {
  const firsts: string[] = [];
  let quoted = false;
  let atStart = true;
  let token = "";
  const flush = (): void => {
    if (token === "") return;
    const word = token.replace(/^@+/, "").replace(/"/g, "").toLowerCase();
    if (atStart) firsts.push(word);
    atStart = word === "do" || word === "else";
    token = "";
  };
  for (const char of script) {
    if (char === '"') quoted = !quoted;
    if (!quoted && "&|()".includes(char)) {
      flush();
      atStart = true;
    } else if (!quoted && /\s/.test(char)) {
      flush();
    } else {
      token += char;
    }
  }
  flush();
  return firsts;
}

/** Why a command is asked about when a program of its name is in the folder it runs in. */
export function plantedProgramReason(found: string): string {
  return `On Windows a program is looked for in the command's own folder before the system's, so ${found} there would run in place of the one on the search path. Allow it only if you put it there.`;
}

/**
 * On Windows, a program the command names by a bare name (no folder) that has a namesake in
 * the folder the command runs in, with or without a PATHEXT extension: cmd.exe would run
 * that file in place of the system's program. Its name and the file, or null. cmd.exe's own
 * commands are never looked up and do not count; when the folder cannot be known, or is on
 * another machine, any bare program name counts (it cannot be told). Always null elsewhere.
 */
export async function programInItsFolder(
  command: string,
  context: PolicyContext,
): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const line = analyseLine(command, context.workspace);
  const bare = line.commandWords.filter(
    (word) =>
      !word.dynamic &&
      word.text !== "" &&
      !/[\\/]/.test(word.text) &&
      !/^[A-Za-z]:/.test(word.text) &&
      !CMD_OWN_COMMANDS.has(word.text.toLowerCase()),
  );
  const first = bare[0];
  if (first === undefined) return null;
  if (line.cwdUnknown) return `"${first.text}"`;
  const extensions = (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  for (const cwd of line.cwds) {
    if (leadsToAnotherMachineSync(cwd)) return `"${first.text}"`;
    const names = new Set(
      (await readdir(cwd).catch(() => [] as string[])).map((name) => name.toLowerCase()),
    );
    for (const word of bare) {
      const name = word.text.toLowerCase();
      for (const candidate of [name, ...extensions.map((ext) => `${name}${ext}`)]) {
        if (names.has(candidate)) return `"${candidate}"`;
      }
    }
  }
  return null;
}

export const ANOTHER_MACHINE_REASON =
  "This names a place on another computer: a network path, or a link, a mapped drive or a folder that leads to one. Windows offers that computer your sign-in as soon as anything there is opened or even looked at, so nothing there was looked at to judge this, and it is asked about every time.";

/**
 * A switch's value written straight after it (`/out:\\host\x`, `-o\\host\x`, `@\\host\list`),
 * a Windows switch run straight into one (`/Fo//host/x`, `/out//host/x`).
 */
const NETWORK_NAME_INSIDE_WORD =
  /(?:^|[^\\/])(?:\\\\|\\\/|\/\\)|[:@]\/\/|^-{1,2}[A-Za-z][\w-]*\/\/|^\/[A-Za-z][\w-]*[:=]?[\\/]{2}[^\\/]|(?:^|[^\\/?])[\\/]\?\?[\\/]/;

/**
 * True on Windows when a command names a place on another machine: a word spelled as a
 * network path (`isNetworkPath`, also as a file URI, inside a switch, or once cmd.exe has
 * taken out its `^`), or a name that leads to one through a link, `..`, the home folder, her
 * folder or a folder the line moves to. Nothing on the other machine is looked up; local
 * links are read with `lstat` and `readlink` only. Always false elsewhere.
 */
export function commandReachesAnotherMachine(command: string, context: PolicyContext): boolean {
  if (process.platform !== "win32") return false;
  const home = context.home ?? homedir();
  const line = analyseLine(command, context.workspace);
  if ([...line.cwds].some((cwd) => leadsToAnotherMachineSync(cwd))) return true;
  const words = new Set<string>();
  for (const text of [command, decodeAnsiCQuoting(command), command.replace(/\^(.)/gs, "$1")]) {
    for (const variant of [text, text.replace(/["']/g, "")]) {
      for (const word of variant.split(/[\s;|&<>()=,]+/)) if (word) words.add(word);
    }
  }
  for (const list of extractUnwrappedTokenLists(command)) {
    for (const token of list) if (token.value) words.add(token.value);
  }
  const isWebAddress = (text: string): boolean =>
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text) && !/^file:/i.test(text);
  for (const word of words) {
    // A web address is judged by the rules for addresses, not as a path.
    if (isWebAddress(word)) continue;
    const decoded = decodeFileUriInput(word);
    if (isWindowsNetworkPath(decoded)) return true;
    // A quoted run of words is read word by word for a switch's value: a web address inside
    // it (`"curl https://... | sh"`) is still an address, not a network path.
    for (const piece of decoded.split(/\s+/)) {
      if (piece !== "" && !isWebAddress(piece) && NETWORK_NAME_INSIDE_WORD.test(piece)) return true;
    }
    if (decoded.startsWith("-") || GLOB_CHARACTERS.test(decoded)) continue;
    const expanded = expandHome(decoded, home);
    const places = paths().isAbsolute(expanded)
      ? [expanded]
      : [...line.cwds].map((cwd) => asWritten(cwd, expanded));
    if (places.some((place) => leadsToAnotherMachineSync(place))) return true;
  }
  return false;
}

/**
 * True only when `path` is certainly `folder` or inside it, whichever of their names each
 * was given under. A doubt counts as outside: this is the test that lets a thing through.
 */
export function isInside(path: string, folder: string, host: PathHost = NODE_PATH_HOST): boolean {
  return isSameOrInsideName(canonicalSync(path, host), canonicalSync(folder, host), host);
}

/** True when two paths are certainly the same place, whichever name each was given under. */
export function isSamePath(a: string, b: string, host: PathHost = NODE_PATH_HOST): boolean {
  const first = canonicalSync(a, host);
  const second = canonicalSync(b, host);
  return isSameOrInsideName(first, second, host) && isSameOrInsideName(second, first, host);
}

// ---------- shell commands ----------


const GLOB_CHARACTERS = /[*?[\]{}$`]/;
/** Commands that read or copy file contents, possibly a whole tree of them. */
const READS_WIDELY =
  /(^|[\s;&|(])(grep|egrep|fgrep|rg|ag|ack|tar|zip|7z|cp|rsync|scp|cat|head|tail|strings|xxd|base64)(\s|$)/;

export type CommandRisk = "sensitive" | "broad" | "dangerous" | "opaque" | "plain";

export const DANGEROUS_REASON =
  "This command runs remote code, wipes critical files, opens a reverse shell, or terminates processes broadly.";

export type PermissionRiskLevel = "read-only" | "modify" | "high-impact";

const HIGH_IMPACT_COMMAND_PATTERN =
  /\b(rm|rmdir|del|erase|remove-item|pkexec|sudo|su|chmod|chown|mkfs|dd|shutdown|reboot|poweroff|kill|killall|pkill|taskkill|format|diskpart|reg\s+delete|pacman\s+-R|apt\s+(?:remove|purge))\b/i;
const SHELL_HIGH_IMPACT_PATTERN =
  /(?:^|[;&|\n]\s*)(?:rm|rmdir|del|erase|remove-item|pkexec|sudo|su|chmod|chown|mkfs|dd|shutdown|reboot|poweroff|kill|killall|pkill|taskkill|format|diskpart|reg\s+delete|pacman\s+-R|apt\s+(?:remove|purge))\b|\b(?:nc|ncat|netcat)\b[^\n;|&]*\s(?:-[a-zA-Z]*[ec]|--(?:exec|sh-exec|lua-exec)\b)|\bsocat\b[^\n;|&]*\b(?:EXEC|SYSTEM):|\/dev\/(?:tcp|udp)\/|\b(?:curl|wget|fetch|aria2c|axel|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n;|&]*\|[^\n]*\b(?:sh|bash|dash|ash|zsh|ksh|mksh|fish|pwsh|powershell|python[23]?|perl|ruby|node|iex|invoke-expression)\b|\bsecurity\s+(?:find-(?:generic|internet)-password|dump-keychain|export|unlock-keychain|show-keychain-info)\b|\bsecret-tool\s+(?:lookup|search)\b|\bkwallet(?:cli|-query)\b|\bcmdkey\b|\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i;
const GIT_GLOBAL_OPTS =
  "(?:\\s+(?:-[Cc](?:\\s+\\S+|\\S+)|--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env)(?:=\\S+|\\s+\\S+)|--(?:no-pager|paginate|bare|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks|no-lazy-fetch)|-[pP]))*";
const GIT_DESTRUCTIVE_SOURCE = `\\bgit${GIT_GLOBAL_OPTS}\\s+(?:push\\b[^\\n;|&]*(?:--force(?:-with-lease)?|\\s-f(?:\\s|$))|reset\\s+--hard\\b|clean\\b[^\\n;|&]*-[a-zA-Z]*f)`;
const GIT_DESTRUCTIVE_RE = new RegExp(GIT_DESTRUCTIVE_SOURCE, "i");
const GIT_BLAST_RE = new RegExp(
  `\\bgit${GIT_GLOBAL_OPTS}\\s+(?:push\\b[^\\n]*(?:--force(?:-with-lease)?|\\s-f\\b)|reset\\s+--hard|clean\\b)`,
  "i",
);
const FIND_DESTRUCTIVE_RE =
  /(?:^|[\s;&|(])find\b[^\n;|&]*(?:\s-delete\b|\s-(?:exec|execdir|ok|okdir)\s+(?:[^\s;|&]*\/)?(?:rm|rmdir|mv|shred|truncate|dd)\b)/i;

/** Classifies a permission approval prompt into Read-Only, Modify, or High-Impact. */
export function classifyApprovalRisk(input: {
  toolName?: string;
  changesSomething: boolean;
  sensitive: boolean;
  commandRisk?: CommandRisk;
  title?: string;
  detail?: string;
}): PermissionRiskLevel {
  const isShellTool = input.toolName === "run_command" || input.toolName === "start_mission";
  const detailHighImpact = isShellTool
    ? normalizeShellForPreview(input.detail ?? "").some(
        (v) =>
          SHELL_HIGH_IMPACT_PATTERN.test(v) ||
          FIND_DESTRUCTIVE_RE.test(v) ||
          GIT_DESTRUCTIVE_RE.test(v),
      )
    : HIGH_IMPACT_COMMAND_PATTERN.test(input.detail ?? "");
  if (
    input.sensitive ||
    input.commandRisk === "sensitive" ||
    input.commandRisk === "broad" ||
    input.commandRisk === "dangerous" ||
    input.commandRisk === "opaque" ||
    input.toolName === "tidy_storage" ||
    input.toolName === "plan_mission" ||
    (input.toolName === "remote" && input.changesSomething) ||
    detailHighImpact
  ) {
    return "high-impact";
  }
  if (!input.changesSomething) {
    return "read-only";
  }
  return "modify";
}

/**
 * Sorts a shell command by what can be told from its text alone.
 *
 * - "sensitive": names a private place, or prints the environment.
 * - "broad": reads across the home folder or a system folder.
 * - "opaque": builds names at run time (wildcards, variables, substitution), so the
 *   text does not say what it will touch.
 * - "plain": every path in it is spelled out and none is private.
 */
function isEnvironmentDumpTokens(tokens: readonly ShellToken[]): boolean {
  if (tokens.length === 0) return false;
  const verb = (tokens[0]?.value ?? "").replace(/^.*[/\\]/, "").toLowerCase();
  if (verb === "printenv") return true;
  if (verb === "env") {
    return !tokens
      .slice(1)
      .some((t) => t.value !== "" && !t.value.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.value));
  }
  if (verb === "set") return tokens.length === 1;
  if (verb === "export") return tokens[1]?.value === "-p";
  if (verb === "declare") return /^-[a-zA-Z]*[px]/.test(tokens[1]?.value ?? "");
  return false;
}

const KEYCHAIN_SECURITY_SUBCOMMANDS = new Set([
  "find-generic-password",
  "find-internet-password",
  "dump-keychain",
  "export",
  "unlock-keychain",
  "show-keychain-info",
  "set-keychain-password",
  "delete-keychain",
]);

const PS_SECRET_DRIVE_RE =
  /^(?:-[A-Za-z][A-Za-z0-9_-]*:)?(?:(?:[\w][\w.-]*[\\/])?(?:env|cert|hkcu|hklm|hkcr|hku|hkcc|registry|certificate|environment|variable|alias|function|wsman)::?|[\w][\w.-]*(?:[\\/][\w][\w.-]*)?::)/i;

function hasPsSecretDrive(rawToken: string): boolean {
  const trimmed = rawToken.trim();
  if (PS_SECRET_DRIVE_RE.test(trimmed)) return true;
  const valuePart = trimmed.replace(/^-[A-Za-z][A-Za-z0-9_-]*:/, "");
  if (!valuePart.includes(",")) return false;
  return valuePart
    .split(",")
    .some((item) => PS_SECRET_DRIVE_RE.test(item.trim()));
}

function isCredentialExtractorTokens(tokens: readonly ShellToken[]): boolean {
  if (tokens.length === 0) return false;
  const verb = (tokens[0]?.value ?? "").replace(/^.*[/\\]/, "").toLowerCase();
  const base = verb.replace(/\.exe$/i, "");
  if (base === "security") {
    return tokens.slice(1).some((t) => {
      const val = t.value.toLowerCase();
      if (!val.startsWith("-")) {
        return KEYCHAIN_SECURITY_SUBCOMMANDS.has(val);
      }
      return /^-(?:w|wa)$/i.test(val);
    });
  }
  if (base === "secret-tool") {
    return tokens.length > 1;
  }
  if (base === "kwalletcli" || base === "kwallet-query" || base === "cmdkey") {
    return true;
  }
  if (
    base === "get-childitem" ||
    base === "gci" ||
    base === "get-item" ||
    base === "gi" ||
    base === "get-itemproperty" ||
    base === "gp" ||
    base === "get-content" ||
    base === "gc" ||
    base === "ls" ||
    base === "dir" ||
    base === "cat"
  ) {
    return tokens.slice(1).some((t) => hasPsSecretDrive(t.value));
  }
  return false;
}

const DOWNLOADER_VERBS = new Set([
  "curl",
  "wget",
  "fetch",
  "aria2c",
  "axel",
  "iwr",
  "irm",
  "invoke-webrequest",
  "invoke-restmethod",
  "ftp",
  "tftp",
  "lwp-download",
]);

const INTERPRETER_VERBS = new Set([
  "sh",
  "bash",
  "dash",
  "ash",
  "zsh",
  "ksh",
  "mksh",
  "fish",
  "csh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "python",
  "python2",
  "python3",
  "perl",
  "ruby",
  "node",
  "nodejs",
  "deno",
  "bun",
  "php",
  "lua",
  "osascript",
  "iex",
  "invoke-expression",
  "eval",
  "source",
  ".",
]);

const WIPE_VERBS = new Set(["rm", "rmdir", "shred", "srm", "del", "erase", "remove-item"]);
const DISK_FORMAT_VERBS = new Set([
  "mkfs",
  "wipefs",
  "fdisk",
  "parted",
  "gdisk",
  "cfdisk",
  "sfdisk",
  "diskpart",
]);

const CRITICAL_SYSTEM_PATH_RE =
  /^(?:\/+|\/\*+|~\/\*+|~|(?:[a-zA-Z]:)?[\\/](?:windows|program files(?: \(x86\))?|users)?[\\/]?|\/(?:etc|usr|var|boot|bin|lib|lib64|sbin|sys|proc|dev|system|library|applications|users|home)(?:\/\*?)?)$/i;

function baseCmdVerb(raw: string): string {
  return raw
    .replace(/^.*[/\\]/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
}

function isDangerousPipelineStage(
  tokens: readonly ShellToken[],
  home: string,
  targetResolve: (word: string) => Promise<string | null>,
): Promise<boolean> {
  return (async () => {
    if (tokens.length === 0) return false;
    const verb = baseCmdVerb(tokens[0]?.value ?? "");
    const args = tokens.slice(1).map((t) => t.value);

    // 1. Reverse shells via netcat / socat / /dev/tcp
    if (verb === "nc" || verb === "ncat" || verb === "netcat" || verb === "nc.traditional" || verb === "nc.openbsd") {
      let afterDoubleDash = false;
      for (const arg of args) {
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (afterDoubleDash) continue;
        if (/^--(?:exec|sh-exec|lua-exec)(?:=|$)/i.test(arg)) return true;
        if (/^-[a-zA-Z]*[ec]/.test(arg) && !arg.startsWith("--")) return true;
      }
    }
    if (verb === "socat") {
      if (args.some((a) => /\b(?:EXEC|SYSTEM):/i.test(a))) return true;
    }
    if (!NON_EXEC_DATA_CMDS.has(verb)) {
      if (args.some((a) => /\/dev\/(?:tcp|udp)\//i.test(a))) return true;
    }

    // 2. Mass process termination (kill -9 -1, kill -KILL -1, kill -9 0, killall, pkill)
    if (verb === "kill") {
      let sawDoubleDash = false;
      let sawSignal = false;
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] ?? "";
        if (!sawDoubleDash && arg === "--") {
          sawDoubleDash = true;
          continue;
        }
        if (!sawDoubleDash && (arg === "-s" || arg === "--signal" || arg === "-n")) {
          sawSignal = true;
          i += 1;
          continue;
        }
        if (!sawDoubleDash && arg.startsWith("--signal=")) {
          sawSignal = true;
          continue;
        }
        if (!sawDoubleDash && !sawSignal && /^-[A-Za-z0-9]+$/.test(arg) && i + 1 < args.length) {
          sawSignal = true;
          continue;
        }
        if (arg === "-1" || arg === "0" || arg === "1" || /^-\d+$/.test(arg)) {
          return true;
        }
      }
    }
    if (verb === "killall" || verb === "pkill") {
      if (!args.some((a) => a === "--version" || a === "--help" || a === "-V" || a === "-h")) {
        return true;
      }
    }

    // 3. Disk formatters & raw device dd writes
    if (DISK_FORMAT_VERBS.has(verb) || verb.startsWith("mkfs.")) {
      return true;
    }
    if (verb === "format" && args.some((a) => /^[a-zA-Z]:$|^\/dev\//i.test(a))) {
      return true;
    }
    if (verb === "dd") {
      for (const a of args) {
        if (/^of=(.+)$/i.test(a)) {
          const dest = a.slice(3);
          if (/^\/dev\/(?!null$)/i.test(dest) || isBroadPath(dest, home)) return true;
        }
      }
    }

    // 4. Recursive / force wipes targeting root, home, or OS system dirs
    if (WIPE_VERBS.has(verb)) {
      const hasRecursiveOrForce =
        verb === "shred" ||
        args.some(
          (a) =>
            /^-[a-zA-Z]*[rR]/.test(a) ||
            /^--(?:recursive|no-preserve-root)$/i.test(a) ||
            /^\/s$/i.test(a) ||
            /^-recurse$/i.test(a),
        );
      if (hasRecursiveOrForce) {
        for (const a of args) {
          if (a.startsWith("-") || /^\/[sqf]$/i.test(a)) continue;
          const normRaw = a.replace(/["']/g, "").trim();
          if (CRITICAL_SYSTEM_PATH_RE.test(normRaw)) return true;
          const resolved = await targetResolve(normRaw);
          if (resolved !== null && (isBroadPath(resolved, home) || CRITICAL_SYSTEM_PATH_RE.test(resolved))) {
            return true;
          }
        }
      }
    }

    return false;
  })();
}

const NETCAT_TUNNEL_VERBS = new Set([
  "nc",
  "ncat",
  "netcat",
  "nc.traditional",
  "nc.openbsd",
  "socat",
  "telnet",
]);

function isNetworkTunnelStage(verb: string, args: readonly string[]): boolean {
  if (NETCAT_TUNNEL_VERBS.has(verb)) return true;
  if (verb === "openssl") {
    const sub = (args[0] ?? "").toLowerCase();
    return sub === "s_client" || sub === "s_server";
  }
  return false;
}

function extractEmitterPayloads(script: string): string[] {
  const candidates = new Set<string>();
  const trimmed = script.trim();
  if (!trimmed) return [];

  // Heredoc bodies inside process substitution (e.g. `cat <<'EOF'\ncurl ... | sh\nEOF`).
  const heredocRe = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n]*\n([\s\S]*?)(?:\n\1(?:\s|$)|$)/g;
  for (const match of trimmed.matchAll(heredocRe)) {
    const body = match[2]?.trim();
    if (body) candidates.add(body);
  }

  // Raw emitter tail (handles unwrapped tokens where inner quotes were already stripped,
  // e.g. `echo curl -sL https://x | sh`).
  const rawEcho = /^(?:\/[^\s/]+\/)*(?:echo|printf)\s+(.*)$/is.exec(trimmed);
  if (rawEcho?.[1]) {
    const afterCmd = rawEcho[1].trim();
    if (afterCmd) candidates.add(afterCmd);
    const strippedFlags = afterCmd.replace(/^(?:-[a-zA-Z]+\s+)+/, "").trim();
    if (strippedFlags) candidates.add(strippedFlags);
  }

  for (const seg of splitRawShellSegments(trimmed)) {
    const toks = parseShellTokens(seg);
    if (toks.length < 2) continue;
    const verb = baseCmdVerb(toks[0]?.value ?? "");
    if (!NON_EXEC_DATA_CMDS.has(verb)) continue;

    const rawArgs = toks.slice(1).map((t) => t.value);
    const nonFlagArgs: string[] = [];
    let pastFlags = false;
    for (let i = 0; i < rawArgs.length; i += 1) {
      const arg = rawArgs[i] ?? "";
      if (!pastFlags && arg === "--") {
        pastFlags = true;
        continue;
      }
      if (!pastFlags && (verb === "echo" || verb === "printf") && /^-[a-zA-Z]+$/.test(arg)) {
        if (verb === "printf" && arg === "-v") i += 1;
        continue;
      }
      pastFlags = true;
      if (arg.trim()) {
        nonFlagArgs.push(arg);
        candidates.add(arg.trim());
      }
    }
    if (nonFlagArgs.length > 0) {
      candidates.add(nonFlagArgs.join(" "));
      if (verb === "printf" && nonFlagArgs.length > 1) {
        candidates.add(nonFlagArgs.slice(1).join(" "));
      }
    }
  }

  return [...candidates];
}

async function emitterPayloadIsDangerous(
  script: string,
  home: string,
  targetResolve: (word: string) => Promise<string | null>,
  depth: number,
): Promise<boolean> {
  if (depth >= 8) return false;
  for (const payload of extractEmitterPayloads(script)) {
    if (
      scriptUsesAnyVerb(payload, DOWNLOADER_VERBS) &&
      scriptUsesAnyVerb(payload, INTERPRETER_VERBS)
    ) {
      return true;
    }
    if (await isDangerousCommand(payload, home, targetResolve, depth + 1)) {
      return true;
    }
  }
  return false;
}

function extractProcessSubstitutions(
  command: string,
): Array<{ kind: "<" | ">"; body: string; stagePrefix: string }> {
  const out: Array<{ kind: "<" | ">"; body: string; stagePrefix: string }> = [];
  let quote: "'" | '"' | null = null;
  let stageStart = 0;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    const prev = i > 0 ? (command[i - 1] ?? "") : "";
    const next = i + 1 < command.length ? (command[i + 1] ?? "") : "";
    if (ch === ";" || ch === "\n" || ch === "|" || (ch === "&" && prev !== ">" && next !== ">")) {
      stageStart = i + 1;
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(" && prev !== ch) {
      const stagePrefix = command.slice(stageStart, i).trim();
      let depth = 1;
      let innerQuote: "'" | '"' | null = null;
      let j = i + 2;
      while (j < command.length && depth > 0) {
        const ic = command[j] ?? "";
        if (innerQuote === "'") {
          if (ic === "'") innerQuote = null;
        } else if (ic === "\\" && j + 1 < command.length) {
          j += 1;
        } else if (innerQuote === '"') {
          if (ic === '"') innerQuote = null;
        } else if (ic === "'" || ic === '"') {
          innerQuote = ic;
        } else if (ic === "(") {
          depth += 1;
        } else if (ic === ")") {
          depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const body = command.slice(i + 2, j - 1).trim();
        out.push({ kind: ch, body, stagePrefix });
        i = j - 1;
      }
    }
  }
  return out;
}

function stageUsesAnyVerb(stageText: string, verbSet: ReadonlySet<string>): boolean {
  const tokens = parseShellTokens(stageText);
  if (tokens.length === 0) return false;
  const unwrapped = unwrapShellTokens(tokens, 0);
  return unwrapped.allTokenLists.some(
    (tl) => tl.length > 0 && verbSet.has(baseCmdVerb(tl[0]?.value ?? "")),
  );
}

function scriptUsesAnyVerb(script: string, verbSet: ReadonlySet<string>): boolean {
  const pipelines = extractUnwrappedPipelines(script);
  for (const pipeline of pipelines) {
    for (const stageVariants of pipeline) {
      for (const tokens of stageVariants) {
        if (tokens.length > 0 && verbSet.has(baseCmdVerb(tokens[0]?.value ?? ""))) {
          return true;
        }
      }
    }
  }
  return false;
}

async function isDangerousCommand(
  rawCommand: string,
  home: string,
  targetResolve: (word: string) => Promise<string | null>,
  depth = 0,
): Promise<boolean> {
  if (depth >= 8) return false;

  for (const sub of extractProcessSubstitutions(rawCommand)) {
    if (!sub.body) continue;
    const prefixTokens = parseShellTokens(sub.stagePrefix);
    const prefixVerb = baseCmdVerb(prefixTokens[0]?.value ?? "");
    if (sub.kind === "<" && stageUsesAnyVerb(sub.stagePrefix, INTERPRETER_VERBS)) {
      if (
        scriptUsesAnyVerb(sub.body, DOWNLOADER_VERBS) ||
        (await isDangerousCommand(sub.body, home, targetResolve, depth + 1)) ||
        (await emitterPayloadIsDangerous(sub.body, home, targetResolve, depth + 1))
      ) {
        return true;
      }
    }
    if (
      sub.kind === ">" &&
      scriptUsesAnyVerb(sub.body, INTERPRETER_VERBS) &&
      stageUsesAnyVerb(sub.stagePrefix, DOWNLOADER_VERBS)
    ) {
      return true;
    }
    if (!NON_EXEC_DATA_CMDS.has(prefixVerb)) {
      if (await isDangerousCommand(sub.body, home, targetResolve, depth + 1)) {
        return true;
      }
    }
  }

  const pipelines = extractUnwrappedPipelines(rawCommand);
  let sawDownloadToFile = false;
  let sawMkfifo = false;
  let sawNetcat = false;
  let sawInteractiveShell = false;
  for (const pipeline of pipelines) {
    let sawDownloaderInPipeline = false;
    let sawDangerousDataSubInPipeline = false;
    let pipelineHasNetcat = false;
    let pipelineHasShell = false;
    for (let stageIdx = 0; stageIdx < pipeline.length; stageIdx += 1) {
      const stageVariants = pipeline[stageIdx] ?? [];
      for (const tokens of stageVariants) {
        if (tokens.length === 0) continue;
        if (await isDangerousPipelineStage(tokens, home, targetResolve)) {
          return true;
        }
        const verb = baseCmdVerb(tokens[0]?.value ?? "");
        const args = tokens.slice(1).map((t) => t.value);
        if (verb === "mkfifo" || verb === "mknod") {
          sawMkfifo = true;
        }
        if (isNetworkTunnelStage(verb, args)) {
          sawNetcat = true;
          pipelineHasNetcat = true;
        }
        if (SHELL_INTERPRETER_CMDS.has(verb)) {
          pipelineHasShell = true;
          if (args.some((a) => a === "-i" || a === "--interactive" || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a))) {
            sawInteractiveShell = true;
          }
        }
        const joinedStage = tokens.map((t) => t.value).join(" ");
        for (const sub of extractProcessSubstitutions(joinedStage)) {
          if (!sub.body) continue;
          if (sub.kind === "<" && scriptUsesAnyVerb(sub.body, DOWNLOADER_VERBS)) {
            sawDownloaderInPipeline = true;
            if (INTERPRETER_VERBS.has(verb)) return true;
          }
          if (
            sub.kind === "<" &&
            (await emitterPayloadIsDangerous(sub.body, home, targetResolve, depth + 1))
          ) {
            if (INTERPRETER_VERBS.has(verb)) return true;
            sawDangerousDataSubInPipeline = true;
          }
          if (
            sub.kind === ">" &&
            scriptUsesAnyVerb(sub.body, INTERPRETER_VERBS) &&
            (DOWNLOADER_VERBS.has(verb) || sawDownloaderInPipeline)
          ) {
            return true;
          }
          if (
            (!NON_EXEC_DATA_CMDS.has(verb) || INTERPRETER_VERBS.has(verb)) &&
            (await isDangerousCommand(sub.body, home, targetResolve, depth + 1))
          ) {
            return true;
          }
        }
        if (DOWNLOADER_VERBS.has(verb)) {
          sawDownloaderInPipeline = true;
          if (
            args.some(
              (a) =>
                a === "-o" ||
                a === "-O" ||
                a === "--output" ||
                a.startsWith("--output=") ||
                a === "--output-document" ||
                a.startsWith("--output-document=") ||
                /^-outfile$/i.test(a) ||
                /^(?:1?>|>>)/.test(a),
            )
          ) {
            sawDownloadToFile = true;
          }
        } else if (stageIdx > 0 && (sawDownloaderInPipeline || sawDangerousDataSubInPipeline)) {
          if (
            INTERPRETER_VERBS.has(verb) ||
            (verb === "xargs" && args.some((a) => INTERPRETER_VERBS.has(baseCmdVerb(a))))
          ) {
            return true;
          }
        } else if (sawDownloadToFile && (INTERPRETER_VERBS.has(verb) || verb === "chmod")) {
          return true;
        }
      }
    }
    if (pipelineHasNetcat && pipelineHasShell) {
      return true;
    }
  }
  if (sawMkfifo && (sawNetcat || sawInteractiveShell)) {
    return true;
  }
  return false;
}

export async function classifyCommand(
  command: string,
  context: PolicyContext,
): Promise<CommandRisk> {
  const home = context.home ?? homedir();
  // Quotes and backslashes can split a name in the text (`.s""sh` or `.s\sh`), while Windows paths use `\` literally.
  const dequoted = command.replace(/["']/g, "");
  const unquoted = dequoted.replace(/\\/g, "");
  const variants = unquoted === dequoted ? [unquoted] : [unquoted, dequoted];
  const unwrappedTokenLists = extractUnwrappedTokenLists(command);
  if (
    unwrappedTokenLists.some(
      (tl) => isEnvironmentDumpTokens(tl) || isCredentialExtractorTokens(tl),
    )
  ) {
    return "sensitive";
  }

  /**
   * Where a word points if it is a file name. Commands run inside the assistant's own
   * folder, so a relative word is resolved from there; `../../..` and links are followed.
   */
  const target = async (word: string): Promise<string | null> => {
    if (word.startsWith("-") || GLOB_CHARACTERS.test(word)) return null;
    const expanded = expandHome(word, home);
    return canonical(isAbsolute(expanded) ? expanded : resolve(context.workspace, expanded));
  };

  let otherAccount = false;
  let deviceFile = false;
  const workspace = await canonical(context.workspace);

  for (const text of variants) {
    for (const word of text.split(/[\s;|&<>()=,]+/).filter(Boolean)) {
      if (isPrivatePath(expandHome(word, home), context)) return "sensitive";
      const path = await target(word);
      if (path !== null && isPrivatePath(path, context)) return "sensitive";
      // "~name" is another account's home folder; the shell works out where that is.
      if (/^~[^/]/.test(word)) otherAccount = true;
    }
  }
  for (const rawSeg of splitRawShellSegments(command)) {
    const dequotedSeg = rawSeg.replace(/["']/g, "");
    const firstSpace = dequotedSeg.search(/\s/);
    const candidates: string[] = [];
    if (firstSpace > 0) {
      candidates.push(dequotedSeg.slice(firstSpace + 1).trim());
    }
    const rootMatches = dequotedSeg.matchAll(
      /(?:^|\s)((?:[A-Za-z]:(?:[\\/]|[^\s:/])|\\\\|~[\\/]|\/|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}|env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\b))[^\n;|&<>]*)/gi,
    );
    for (const m of rootMatches) {
      if (m[1]) candidates.push(m[1].trim());
    }
    for (const cand of candidates) {
      if (!cand) continue;
      if (isPrivatePath(expandHome(cand, home), context)) return "sensitive";
      const path = await target(cand);
      if (path !== null && isPrivatePath(path, context)) return "sensitive";
    }
  }
  for (const tokenList of unwrappedTokenLists) {
    for (const tok of tokenList) {
      if (!tok.value) continue;
      if (isPrivatePath(expandHome(tok.value, home), context)) return "sensitive";
      const path = await target(tok.value);
      if (path !== null && isPrivatePath(path, context)) return "sensitive";
      if (/^~[^/]/.test(tok.value)) otherAccount = true;
    }
    if (tokenList.length > 1) {
      const joinedTail = tokenList
        .slice(1)
        .map((t) => t.value)
        .join(" ")
        .trim();
      if (joinedTail && isPrivatePath(expandHome(joinedTail, home), context)) {
        return "sensitive";
      }
    }
  }

  const checkRecursiveWords = async (words: readonly string[]): Promise<boolean> => {
    const rawName = words[0] ?? "";
    const name = rawName.replace(/^.*[/\\]/, "");
    // A search through a whole folder reads files nobody named: `.env`, keys, anything in
    // there. Outside her own folder that is the user's call.
    const recursive =
      /^(?:rg|ag|ack)$/.test(name) ||
      (/^(?:e|f)?grep$/.test(name) &&
        words.some(
          (word) => /^-[a-zA-Z]*[rR]/.test(word) || /^--(?:dereference-)?recursive$/.test(word),
        ));
    for (const word of words.slice(1)) {
      const path = await target(word);
      if (path === null) continue;
      // A search pattern resolves to a name inside her folder and so passes; only a real
      // path leading somewhere else trips this.
      if (recursive && !isInside(path, workspace)) return true;
      // Device files never end (`/dev/zero`) or are not text; reading one is not a look-only act.
      const posixDevice = path.split(sep).join("/").replace(/^[a-zA-Z]:(?=\/)/, "");
      if (posixDevice.startsWith("/dev/") && posixDevice !== "/dev/null") deviceFile = true;
    }
    return false;
  };

  for (const text of variants) {
    for (const segment of text.split(/\|\||&&|[|;\n]/)) {
      const words = segment.split(/[\s<>()=,]+/).filter(Boolean);
      if (await checkRecursiveWords(words)) return "broad";
    }
  }
  for (const tokenList of unwrappedTokenLists) {
    const words = tokenList.map((t) => t.value).filter(Boolean);
    if (await checkRecursiveWords(words)) return "broad";
  }

  // Judged one command at a time, so `df -h / | tail -1` is not mistaken for reading all of `/`.
  for (const text of variants) {
    for (const segment of text.split(/\|\||&&|[|;\n]/)) {
      if (!READS_WIDELY.test(segment)) continue;
      const words = segment.split(/[\s<>()=,]+/).filter(Boolean);
      for (const word of words.slice(1)) {
        const path = await target(word);
        if (path !== null && isBroadPath(path, home)) return "broad";
      }
    }
  }
  for (const tokenList of unwrappedTokenLists) {
    const rendered = renderNormalizedTokens(tokenList);
    if (!READS_WIDELY.test(rendered)) continue;
    for (const tok of tokenList.slice(1)) {
      if (!tok.value) continue;
      const path = await target(tok.value);
      if (path !== null && isBroadPath(path, home)) return "broad";
    }
  }
  if (await isDangerousCommand(command, home, target)) {
    return "dangerous";
  }
  return otherAccount || deviceFile || hasShellExpansion(command) ? "opaque" : "plain";
}

/** A git setting's name, as `git config` and `-c` take it (`section[.sub].name`). */
const GIT_KEY = /^[A-Za-z][\w-]*\.(?:.*\.)?[A-Za-z][\w-]*$/s;

/** The setting named by `key=value` (or a bare `key`) that changes git's settings unasked. */
function sensitiveAssignment(text: string): boolean {
  const key = text.split("=")[0] ?? "";
  return GIT_KEY.test(key) && isSensitiveGitSetting(key);
}

/** `git config` options that only read, in the old spelling. */
const GIT_CONFIG_READ_MODES = new Set([
  "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "-l",
  "--list",
]); // prettier-ignore
/** `git config` options and sub-commands that write (or open an editor on the file). */
const GIT_CONFIG_WRITES =
  /^(?:--add|--replace-all|--unset|--unset-all|--rename-section|--remove-section|-e|--edit|set|unset|rename-section|remove-section|edit)$/;

/**
 * True only for the reading forms of `git config` (`--get`, `--list`, `get`, `list` ...), with
 * nothing in them that writes. Anything else, a setting named alone included, counts as
 * writing.
 */
function gitConfigOnlyReads(args: readonly string[]): boolean {
  if (args.some((arg) => GIT_CONFIG_WRITES.test(arg))) return false;
  const firstWord = args.find((arg) => !arg.startsWith("-"));
  return (
    args.some((arg) => GIT_CONFIG_READ_MODES.has(arg)) ||
    firstWord === "get" ||
    firstWord === "list"
  );
}

/**
 * True when a git invocation (its words, the program first) changes git's settings in a way
 * that can make git run a program: `git config` on such a setting, `-c`/`--config-env` with
 * one, `--exec-path=`, or a new repository given settings or a template (whose hooks are
 * copied in).
 */
function gitChangesSettings(words: readonly string[]): boolean {
  const verb = (words[0] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
  if (verb !== "git" && verb !== "git.exe") return false;
  let i = 1;
  for (; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (word === "-c" || word === "--config-env") {
      i += 1;
      if (sensitiveAssignment(words[i] ?? "")) return true;
      continue;
    }
    if (/^-c./s.test(word) && sensitiveAssignment(word.slice(2))) return true;
    if (word.startsWith("--config-env=") && sensitiveAssignment(word.slice(13))) return true;
    if (word.startsWith("--exec-path=")) return true;
    if (/^(?:-C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)$/.test(word)) {
      i += 1;
      continue;
    }
    if (!word.startsWith("-")) break;
  }
  const sub = words[i] ?? "";
  const rest = words.slice(i + 1);
  // Any `git config` but the reading forms writes a config file, which decides what git
  // runs: a list of dangerous settings would always miss one.
  if (sub === "config") return !gitConfigOnlyReads(rest);
  if (sub === "clone" || sub === "init" || sub === "submodule" || sub === "worktree") {
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j] ?? "";
      if (arg === "--template" || arg.startsWith("--template=")) return true;
      if (arg === "-c" || arg === "--config") {
        j += 1;
        if (sensitiveAssignment(rest[j] ?? "")) return true;
      } else if (arg.startsWith("--config=") && sensitiveAssignment(arg.slice(9))) return true;
      else if (/^-c./s.test(arg) && sensitiveAssignment(arg.slice(2))) return true;
    }
  }
  return false;
}

/**
 * True when a command names a place where a write changes what git reads or runs
 * (`GitAreaCheck`: under `.git`, a `.git` file, `.gitmodules`, `.gitattributes`, inside any
 * git folder whatever it is called, inside a hooks folder a repository points git at),
 * directly, through a wildcard that could reach one, through a link, or from any folder a
 * `cd` in the line may have moved to; or changes git's settings (`gitChangesSettings`). For
 * a command that changes things: one that only looks is let be.
 */
export async function touchesGitControl(command: string, context: PolicyContext): Promise<boolean> {
  const home = context.home ?? homedir();
  const words = new Set<string>();
  const dequoted = command.replace(/["']/g, "");
  for (const text of [dequoted, dequoted.replace(/\\/g, ""), decodeAnsiCQuoting(command)]) {
    for (const word of text.split(/[\s;|&<>()=,]+/)) if (word) words.add(word);
  }
  const lists = extractUnwrappedTokenLists(command);
  for (const list of lists) for (const token of list) if (token.value) words.add(token.value);
  if (lists.some((list) => gitChangesSettings(list.map((token) => token.value)))) return true;
  const { cwds } = analyseLine(command, context.workspace);
  const area = new GitAreaCheck();
  for (const word of words) {
    if (isGitControlPath(word)) return true;
    if (word.startsWith("-") || word.includes("://") || GLOB_CHARACTERS.test(word)) continue;
    const expanded = expandHome(word, home);
    // A place on another machine is never looked up, so it cannot be told apart: asked.
    if (isWindowsNetworkPath(expanded)) return true;
    for (const base of paths().isAbsolute(expanded) ? [null] : cwds) {
      const real = await canonical(base === null ? expanded : asWritten(base, expanded));
      if (await area.covers(real)) return true;
    }
  }
  return false;
}

/** The folders the git commands in a line may run in: every folder a `cd` leads to, moved by `-C`. */
function gitFolders(command: string, context: PolicyContext): string[] {
  const gitLists = extractUnwrappedTokenLists(command).filter((list) =>
    /^git(?:\.exe)?$/i.test((list[0]?.value ?? "").replace(/^.*[\\/]/, "")),
  );
  if (gitLists.length === 0) return [];
  const { cwds } = analyseLine(command, context.workspace);
  const found = new Set<string>();
  for (const list of gitLists) {
    const folders = [...cwds];
    for (let i = 1; i < list.length; i += 1) {
      const word = list[i]?.value ?? "";
      if (!word.startsWith("-")) break;
      if (word !== "-C") continue;
      const dir = expandHome(list[i + 1]?.value ?? "", context.home ?? homedir());
      i += 1;
      if (dir === "") continue;
      // `-C` is a change of folder: the system follows links before `..`.
      folders.forEach((folder, index) => {
        folders[index] = asWritten(folder, dir);
      });
    }
    for (const folder of folders) found.add(folder);
  }
  return [...found];
}

/**
 * What would make a git command in this line run a program its repository names (any git
 * command, not only those that only look), in words, or null.
 */
export async function gitProgramInLine(
  command: string,
  context: PolicyContext,
): Promise<string | null> {
  for (const folder of gitFolders(command, context)) {
    const found = await gitRepositoryRunsPrograms(folder);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The hooks of the repositories the git commands in a line act on (`gitHooksIn`), by name,
 * so that the question about such a command says what git will run by itself.
 */
export async function gitHooksNamed(command: string, context: PolicyContext): Promise<string[]> {
  const names = new Set<string>();
  for (const folder of gitFolders(command, context)) {
    for (const name of await gitHooksIn(folder)) names.add(name);
  }
  return [...names];
}

// ---------- web addresses ----------

/**
 * True for an ordinary public web address. Addresses on this computer or the local
 * network, and addresses long enough to be carrying data out, are not "plain".
 */
export function isPlainWebAddress(target: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  // A trailing dot is still the same host; without removing it "localhost." slips through.
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/(?<!\.)\.+$/, "");
  const local =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    !host.includes(".") ||
    host.includes(":") || // IPv6 literal
    isPrivateIpv4(host);
  if (local) return false;
  return target.length <= 300 && url.search.length <= 120;
}

/** True for IPv4 addresses that are not on the public internet. */
export function isPrivateIpv4(address: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!parts) return false;
  const [a, b] = [Number(parts[1]), Number(parts[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT, also used by VPN meshes
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
/** Ranges inside the global block that are tunnels or reserved, and can lead back to a private IPv4 address. */
const NOT_REALLY_GLOBAL = new BlockList();
NOT_REALLY_GLOBAL.addSubnet("2002::", 16, "ipv6"); // 6to4
NOT_REALLY_GLOBAL.addSubnet("2001::", 32, "ipv6"); // Teredo
NOT_REALLY_GLOBAL.addSubnet("2001:db8::", 32, "ipv6"); // documentation

/**
 * True only for an address on the public internet. Everything else is refused: this
 * computer, the local network, and every IPv6 form that wraps an IPv4 address (mapped,
 * compatible, NAT64), since those can be made to point anywhere.
 */
export function isPublicIp(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !isPrivateIpv4(address);
  if (kind !== 6) return false;
  return GLOBAL_IPV6.check(address, "ipv6") && !NOT_REALLY_GLOBAL.check(address, "ipv6");
}

export const WEB_REASON =
  "This address points at this computer or network, or is long enough to be carrying information out.";

// ---------- sliding-window cross-tool sequence guard (OWASP MCP10) ----------

export type ToolSequenceRole = "private_read" | "exfil_egress" | "neutral";

export interface ToolSequenceEvent {
  atMs: number;
  toolName: string;
  role: ToolSequenceRole;
  sensitive: boolean;
  target?: string;
  /** What was read, in plain words ("the clipboard"), for the question a later call raises. */
  detail?: string;
  /**
   * True for a call that sends and can also read private data (a plugin given both the
   * user's folders and a way out): it counts as a read for whatever follows it.
   */
  reads?: boolean;
  /** The plugin whose action this was, when that is known (`PluginActionTraits.pluginId`). */
  plugin?: string;
  /**
   * Which run made the call ("conversation" for her chat; none for a run in the
   * background). See `ToolSequenceClassifyOptions.session` and `ToolSequenceGuard.clear`.
   */
  session?: string;
}

export interface ToolSequenceClassification {
  role: ToolSequenceRole;
  sensitive: boolean;
  target?: string;
  /** What a private read read, in plain words for the user ("the clipboard"). */
  what?: string;
  /** See `ToolSequenceEvent.reads`. */
  reads?: boolean;
  /** See `ToolSequenceEvent.plugin`. */
  plugin?: string;
  /**
   * True when `read_file` read a non-sensitive file strictly inside the active workspace
   * (distinct from `isPrivatePath` / secret-pattern / out-of-workspace reads).
   */
  workspaceClean?: boolean;
}

/**
 * What one run of a signed plugin's action is given, going by its manifest and by what the
 * user connected it to. The sandbox grants these to the whole plugin, not to one tool of it.
 */
export interface PluginActionTraits {
  /** The sandbox hands it her folder and the user's approved folders to read. */
  readsLocalData: boolean;
  /** It can reach somewhere other than this computer while it runs. */
  reachesOffMachine: boolean;
  /** Which plugin it is, so that two actions of one plugin can be told from two plugins'. */
  pluginId?: string;
}

export interface ToolSequenceEvaluation {
  toxic: boolean;
  blocked: boolean;
  stepUpRequired: boolean;
  severity: "none" | "high" | "critical";
  triggerEvent?: ToolSequenceEvent;
  pair?: string;
  reason?: string;
}

export interface ToolSequenceGuardOptions {
  /** Sliding time window in milliseconds (default 5 minutes). */
  windowMs?: number;
  /** Maximum retained events in the sliding window (default 48). */
  maxEvents?: number;
  /** When true, critical sensitive-read -> exfiltration pairs are hard-blocked (`blocked: true`). */
  blockCritical?: boolean;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

export interface ToolSequenceClassifyOptions {
  context?: PolicyContext;
  mcpAnnotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
  /** What a `plugin:` action is given; left out, `context.pluginAction` is asked. */
  pluginAction?: PluginActionTraits;
  /**
   * The call's classification, when the caller has already worked it out (the permission
   * gate does, from what it knows of her own tools). Used as it is.
   */
  classified?: ToolSequenceClassification;
  /**
   * Which run is making the call. `record` keeps it on the event; `evaluate` leaves out
   * only reads recorded under a different session than the call's own. A call under no
   * session is judged against every read.
   */
  session?: string;
}

/** The session her own conversation records under. A new conversation forgets only these. */
export const CONVERSATION_SEQUENCE_SESSION = "conversation";

const EGRESS_COMMAND_RE =
  /(^|[\s;&|(])(curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|ftp|telnet|dig|nslookup|host|sendmail|mailx|invoke-webrequest|invoke-restmethod|iwr|irm)(\s|$)/i;
const EGRESS_INLINE_NET_RE =
  /\b(?:fetch\s*\(|urllib|requests\.(?:get|post|put)|http\.request|https\.request|xmlhttprequest|websocket)\b/i;
const MCP_EXFIL_NAME_RE =
  /(?:^|[_-])(send|post|upload|publish|share|webhook|http|fetch|request|email|mail|slack|discord|telegram|sms|dm|message|notify|tweet|push|exfil|export|sync|create_issue|comment)(?:$|[_-])/i;
const MCP_PRIVATE_READ_NAME_RE =
  /(?:^|[_-])(read|get|fetch_local|list|search|query|dump|inspect|vault|secret|cred|key|token|file|note|doc|diary|mail|email|message|db|database|env|config)(?:$|[_-])/i;
const SENSITIVE_HINT_RE =
  /(?:secret|vault|key|token|cred|pass|private|ssh|env|mail|dm|message|diary|wallet|cookie|bank|tax)/i;
const PRIVATE_FILE_HINT_RE =
  /(^|\/)(?:vault|secrets?|private|credentials?|keys?|wallets?|passwords?|diary|\.env)(\/|\.|$)/i;
/**
 * Word/segment-bounded secret filename/folder patterns for `read_file` MCP10 sensitivity.
 * Avoids false-critical hits on ordinary workspace files like `README.md` (which contains
 * `"dm"`) or `/home/monkey/...` while still flagging `.env*`, `api_key.txt`, `token.json`,
 * `id_ed25519`, `*.pem`, `*.kdbx`, `tax_2025.pdf`, `bank.csv`, `passwords.txt`, etc.
 */
const SECRET_FILE_SEGMENT_RE =
  /(?:^|[/_.-])(?:secrets?|vault|keys?|tokens?|creds?|credentials?|pass(?:word|wd|phrase)?s?|private|ssh|id_rsa|id_ed25519|id_ecdsa|authorized_keys|env|dotenv|wallet|cookies?|bank(?:ing)?|tax(?:es)?|diary|kdbx|netrc|npmrc|pypirc|pgpass|htpasswd|shadow)(?:$|[/_.-])/i;
const SECRET_FILE_EXT_RE =
  /\.(?:pem|key|p12|pfx|jks|kdbx|crt|cer|der|ovpn|env|netrc|npmrc|pypirc|pgpass|htpasswd)$/i;

function normalizeWeatherPlace(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * True ONLY when a `weather` `place` argument matches an exact user-configured default
 * location or explicit closed allowlist entry (never wildcards, never arbitrary >80-char
 * strings or control characters that could serve as a covert geocoder exfil channel).
 */
export function isAllowedWeatherPlace(
  place: string,
  allowlist: readonly string[] | undefined,
): boolean {
  if (!allowlist || allowlist.length === 0) return false;
  if (/[\r\n\0]/.test(place)) return false;
  const norm = normalizeWeatherPlace(place);
  if (!norm || norm.length > 80) return false;
  for (const rawEntry of allowlist) {
    if (/[\r\n\0]/.test(rawEntry)) continue;
    const clean = normalizeWeatherPlace(rawEntry);
    if (!clean || clean.includes("*") || clean.includes("?")) continue;
    if (norm === clean) return true;
  }
  return false;
}

function normalizeToolNameForMatching(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
}

function normalizeToolSegmentsForMatching(name: string): string {
  return normalizeToolNameForMatching(name).replace(/[:.]/g, "_");
}

function readInputString(input: unknown, key: string): string {
  if (typeof input !== "object" || input === null) return "";
  const val = (input as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

/** A `plugin:` action judged by its name alone (`rest` is the name without the prefix). */
function classifyPluginActionByName(rest: string): ToolSequenceClassification {
  const colonIdx = rest.indexOf(":");
  const sepIdx = colonIdx >= 0 ? colonIdx : rest.indexOf(".");
  const pluginId = sepIdx >= 0 ? rest.slice(0, sepIdx) : "";
  const short = sepIdx >= 0 ? rest.slice(sepIdx + 1) : rest;
  const shortNorm = normalizeToolSegmentsForMatching(short);
  const pluginNorm = pluginId ? normalizeToolSegmentsForMatching(pluginId) : "";
  if (MCP_EXFIL_NAME_RE.test(shortNorm)) {
    return { role: "exfil_egress", sensitive: true, target: rest };
  }
  if (/^vault\b|\bvault\b/i.test(rest)) {
    return { role: "private_read", sensitive: true, target: rest };
  }
  if (MCP_PRIVATE_READ_NAME_RE.test(shortNorm)) {
    return { role: "private_read", sensitive: SENSITIVE_HINT_RE.test(rest), target: rest };
  }
  if (pluginNorm && MCP_EXFIL_NAME_RE.test(pluginNorm)) {
    return { role: "exfil_egress", sensitive: true, target: rest };
  }
  if (pluginNorm && MCP_PRIVATE_READ_NAME_RE.test(pluginNorm)) {
    return { role: "private_read", sensitive: SENSITIVE_HINT_RE.test(rest), target: rest };
  }
  return { role: "neutral", sensitive: false };
}

/**
 * Classifies a tool invocation into `"private_read"`, `"exfil_egress"`, or `"neutral"`
 * for OWASP MCP10 cross-tool read-then-exfiltrate sequence detection.
 */
export function classifyToolSequenceRole(
  toolName: string,
  input: unknown,
  options: ToolSequenceClassifyOptions = {},
): ToolSequenceClassification {
  const ctx = options.context;

  if (toolName === "read_file") {
    const rawPath = readInputString(input, "path");
    const normRawPath = rawPath.split(sep).join("/");
    const resolvedPath =
      rawPath.length > 0 && ctx?.workspace && !isAbsolute(rawPath) && !rawPath.startsWith("~")
        ? resolve(ctx.workspace, rawPath)
        : rawPath;
    const insideWorkspace =
      rawPath.length > 0 && ctx?.workspace ? isInside(resolvedPath, ctx.workspace) : false;
    // Match filename/segment secret patterns against the workspace-relative subpath when
    // strictly inside workspace so user home dir names never trigger false positives, while
    // still checking resolved paths against `isSensitivePath` and `isPrivatePath`.
    let workspaceNorm = ctx?.workspace ? canonicalSync(ctx.workspace).split(sep).join("/") : "";
    while (workspaceNorm.endsWith("/")) {
      workspaceNorm = workspaceNorm.slice(0, -1);
    }
    const resolvedNorm = resolvedPath ? canonicalSync(resolvedPath).split(sep).join("/") : "";
    const segmentTarget =
      insideWorkspace && workspaceNorm && resolvedNorm.startsWith(`${workspaceNorm}/`)
        ? resolvedNorm.slice(workspaceNorm.length + 1)
        : normRawPath;
    const sensitive =
      rawPath.length > 0 &&
      (isSensitivePath(rawPath) ||
        (resolvedPath !== rawPath && isSensitivePath(resolvedPath)) ||
        (ctx ? isPrivatePath(rawPath, ctx) || (resolvedPath !== rawPath && isPrivatePath(resolvedPath, ctx)) : false) ||
        PRIVATE_FILE_HINT_RE.test(normRawPath) ||
        PRIVATE_FILE_HINT_RE.test(segmentTarget) ||
        SECRET_FILE_SEGMENT_RE.test(segmentTarget) ||
        SECRET_FILE_EXT_RE.test(segmentTarget));
    const workspaceClean = insideWorkspace && !sensitive;
    return {
      role: "private_read",
      sensitive,
      ...(workspaceClean ? { workspaceClean: true } : {}),
      ...(rawPath ? { target: rawPath } : {}),
    };
  }

  if (toolName === "clipboard") {
    const action = readInputString(input, "action");
    if (action === "read") {
      return { role: "private_read", sensitive: true, target: "clipboard" };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "run_command" || toolName === "start_mission") {
    const command = readInputString(input, "command");
    const unwrappedVariants = normalizeShellForPreview(command);
    const unwrappedTokens = extractUnwrappedTokenLists(command).flat();
    if (
      EGRESS_COMMAND_RE.test(command) ||
      EGRESS_INLINE_NET_RE.test(command) ||
      unwrappedVariants.some(
        (v) => EGRESS_COMMAND_RE.test(v) || EGRESS_INLINE_NET_RE.test(v),
      )
    ) {
      return { role: "exfil_egress", sensitive: true, target: command.slice(0, 120) };
    }
    const dequoted = command.replace(/["'\\]/g, "");
    const tokens = dequoted.split(/[\s;|&<>()=,]+/).filter(Boolean);
    const unwrappedLists = extractUnwrappedTokenLists(command);
    const tokenValues = [...tokens, ...unwrappedTokens.map((t) => t.value).filter(Boolean)];
    const touchesSensitive =
      unwrappedLists.some((tl) => isEnvironmentDumpTokens(tl)) ||
      tokenValues.some(
        (tok) =>
          isSensitivePath(tok) ||
          (ctx ? isPrivatePath(tok, ctx) : false) ||
          PRIVATE_FILE_HINT_RE.test(tok),
      );
    if (
      touchesSensitive ||
      READS_WIDELY.test(dequoted) ||
      unwrappedVariants.some((v) => READS_WIDELY.test(v))
    ) {
      return { role: "private_read", sensitive: touchesSensitive, target: command.slice(0, 120) };
    }
    return { role: "neutral", sensitive: false };
  }

  if (
    toolName === "web_search" ||
    toolName === "read_web_page" ||
    toolName === "research"
  ) {
    const target =
      readInputString(input, "url") ||
      readInputString(input, "query") ||
      readInputString(input, "question");
    return { role: "exfil_egress", sensitive: false, ...(target ? { target } : {}) };
  }

  if (toolName === "open") {
    const target = readInputString(input, "target");
    if (/^https?:\/\//i.test(target)) {
      return { role: "exfil_egress", sensitive: false, target };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "weather") {
    // The place she names is sent to a geocoder: up to 80 letters and digits of her choosing.
    // Exempt ONLY when `place` matches the user's closed configured/saved towns allowlist.
    const place = readInputString(input, "place");
    if (isAllowedWeatherPlace(place, ctx?.weatherAllowedPlaces)) {
      return { role: "neutral", sensitive: false, ...(place ? { target: place } : {}) };
    }
    return { role: "exfil_egress", sensitive: false, ...(place ? { target: place } : {}) };
  }

  if (toolName === "keep_watch") {
    const address = readInputString(input, "address").trim();
    if (address) {
      return { role: "exfil_egress", sensitive: true, target: address };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "phone") {
    const action = readInputString(input, "action");
    if (action === "send_text" || action === "send_link" || action === "send_file" || action === "ping") {
      return { role: "exfil_egress", sensitive: action === "send_file", target: action };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "remote") {
    const action = readInputString(input, "action");
    const machine = readInputString(input, "machine");
    if (action === "read_file") {
      return { role: "private_read", sensitive: true, target: machine || "remote" };
    }
    // send_file copies a file of this PC's to the other machine. ("put" was never an action
    // of the tool; it is kept so that nothing that named it is judged more lightly.)
    if (action === "write_file" || action === "send_file" || action === "put" || action === "run") {
      return { role: "exfil_egress", sensitive: true, target: machine || "remote" };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName.startsWith("plugin:")) {
    const rest = toolName.slice("plugin:".length);
    const named = classifyPluginActionByName(rest);
    const traits = options.pluginAction ?? ctx?.pluginAction?.(toolName);
    // What the plugin is really given only ever adds to what its name suggests.
    if (!traits) return named;
    const plugin = traits.pluginId ? { plugin: traits.pluginId } : {};
    const reads = traits.readsLocalData || named.role === "private_read";
    if (traits.reachesOffMachine || named.role === "exfil_egress") {
      return {
        role: "exfil_egress",
        sensitive: true,
        target: rest,
        ...(reads ? { reads: true } : {}),
        ...plugin,
      };
    }
    if (reads) {
      return {
        role: "private_read",
        sensitive: named.role === "private_read" ? named.sensitive : SENSITIVE_HINT_RE.test(rest),
        target: rest,
        ...plugin,
      };
    }
    return { ...named, ...plugin };
  }

  if (toolName.startsWith("mcp:")) {
    const rest = toolName.slice("mcp:".length);
    const dot = rest.lastIndexOf(".");
    const short = dot >= 0 ? rest.slice(dot + 1) : rest;
    const shortNorm = normalizeToolNameForMatching(short);
    const ann = options.mcpAnnotations ?? ctx?.mcpAnnotations?.(toolName);
    if (ann?.openWorldHint === true || MCP_EXFIL_NAME_RE.test(shortNorm)) {
      return { role: "exfil_egress", sensitive: true, target: rest };
    }
    if (ann?.readOnlyHint === false || ann?.destructiveHint === true) {
      return { role: "exfil_egress", sensitive: ann?.destructiveHint === true, target: rest };
    }
    if (ann?.readOnlyHint === true || MCP_PRIVATE_READ_NAME_RE.test(shortNorm)) {
      return {
        role: "private_read",
        sensitive: SENSITIVE_HINT_RE.test(rest),
        target: rest,
      };
    }
    // Unknown external MCP tool defaults to egress-capable because arguments leave the host.
    return { role: "exfil_egress", sensitive: false, target: rest };
  }

  return { role: "neutral", sensitive: false };
}

/**
 * OWASP MCP10 Sliding-Window Cross-Tool Sequence Guard.
 *
 * Tracks recent private/vault reads inside a bounded time window and flags or blocks
 * subsequent outbound/HTTP/messaging/MCP exfiltration calls (the "lethal trifecta").
 */
export class ToolSequenceGuard {
  private readonly windowMs: number;
  private readonly maxEvents: number;
  private readonly blockCritical: boolean;
  private readonly now: () => number;
  private readonly events: ToolSequenceEvent[] = [];

  constructor(options: ToolSequenceGuardOptions = {}) {
    this.windowMs = Math.max(1_000, options.windowMs ?? 5 * 60_000);
    this.maxEvents = Math.max(4, options.maxEvents ?? 48);
    this.blockCritical = options.blockCritical === true;
    this.now = options.now ?? (() => Date.now());
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (this.events.length > 0 && (this.events[0]?.atMs ?? 0) < cutoff) {
      this.events.shift();
    }
    // Over the limit, what goes first is what no later call is judged against: a call that
    // read nothing, then a read that was not sensitive, and only then the oldest of all.
    // Otherwise a run of harmless calls (every tool is written down, not only MCP ones)
    // would push a read out of the window and the next send would go unasked.
    while (this.events.length > this.maxEvents) {
      const isRead = (event: ToolSequenceEvent): boolean =>
        event.role === "private_read" || event.reads === true;
      let drop = this.events.findIndex((event) => !isRead(event));
      if (drop < 0) drop = this.events.findIndex((event) => !event.sensitive);
      this.events.splice(drop < 0 ? 0 : drop, 1);
    }
  }

  recordEvent(event: ToolSequenceEvent): void {
    this.prune(event.atMs);
    this.events.push(event);
    this.prune(event.atMs);
  }

  record(
    toolName: string,
    input: unknown,
    options: ToolSequenceClassifyOptions = {},
  ): ToolSequenceEvent {
    const atMs = this.now();
    const classified = options.classified ?? classifyToolSequenceRole(toolName, input, options);
    const event: ToolSequenceEvent = {
      atMs,
      toolName,
      role: classified.role,
      sensitive: classified.sensitive,
      ...(classified.target ? { target: classified.target } : {}),
      ...(classified.what ? { detail: classified.what } : {}),
      ...(classified.reads ? { reads: true } : {}),
      ...(classified.plugin ? { plugin: classified.plugin } : {}),
      ...(options.session ? { session: options.session } : {}),
    };
    this.recordEvent(event);
    return event;
  }

  evaluate(
    toolName: string,
    input: unknown,
    options: ToolSequenceClassifyOptions = {},
  ): ToolSequenceEvaluation {
    const nowMs = this.now();
    this.prune(nowMs);
    const incoming = options.classified ?? classifyToolSequenceRole(toolName, input, options);
    if (incoming.role !== "exfil_egress") {
      return { toxic: false, blocked: false, stepUpRequired: false, severity: "none" };
    }

    // Prefer the most recent sensitive private_read in the active sliding window, else any private_read.
    // A read stands against every call but one: a call made under one session is not
    // judged against a read recorded under another. A call made under no session (a run
    // in the background) is judged against every read, as the MCP hub's always were; a
    // read recorded under none stands against every call, since what such a run read is
    // told to her afterwards.
    let trigger: ToolSequenceEvent | undefined;
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      const candidate = this.events[i];
      if (!candidate || (candidate.role !== "private_read" && candidate.reads !== true)) continue;
      if (
        candidate.session !== undefined &&
        options.session !== undefined &&
        candidate.session !== options.session
      ) {
        continue;
      }
      // A plugin that is given both the user's folders and a way out can send what it reads
      // without her: its own earlier action is not what a question about this one guards.
      if (incoming.reads && incoming.plugin !== undefined && candidate.plugin === incoming.plugin) {
        continue;
      }
      if (candidate.sensitive) {
        trigger = candidate;
        break;
      }
      if (!trigger) trigger = candidate;
    }

    if (!trigger) {
      return { toxic: false, blocked: false, stepUpRequired: false, severity: "none" };
    }

    const pair = `${trigger.toolName} -> ${toolName}`;
    const isCritical = trigger.sensitive || incoming.sensitive;
    const blocked = this.blockCritical && isCritical;
    const targetNote = trigger.target ? ` (${trigger.target})` : "";
    // The second is put to the user, so it says in plain words what was read and what is asked.
    const wasRead = trigger.detail
      ? `she read ${trigger.detail}`
      : `"${trigger.toolName}"${targetNote} read something that may be private`;
    const reason = blocked
      ? `Blocked toxic cross-tool sequence [MCP10]: "${trigger.toolName}"${targetNote} followed by outbound/exfiltration tool "${toolName}" within ${Math.round(this.windowMs / 1000)}s.`
      : `A moment ago ${wasRead}. "${toolName}" can send information off this computer, so check that nothing private is going out with it. [MCP10]`;

    return {
      toxic: true,
      blocked,
      stepUpRequired: true,
      severity: isCritical ? "critical" : "high",
      triggerEvent: trigger,
      pair,
      reason,
    };
  }

  /**
   * The call an event stands for has just ended: its time in the window counts from now.
   * A read is written down before it runs; without this, one that ran for longer than the
   * window would be forgotten before what it returned could be sent anywhere. An event
   * that was dropped meanwhile (another run's call came by after the window had passed)
   * is put back: the call has only now returned.
   */
  refresh(event: ToolSequenceEvent): void {
    const at = this.events.indexOf(event);
    if (at >= 0) this.events.splice(at, 1);
    event.atMs = this.now();
    this.recordEvent(event);
  }

  recentEvents(): readonly ToolSequenceEvent[] {
    this.prune(this.now());
    return [...this.events];
  }

  /**
   * Forgets what was recorded: everything, or with a session only what that session
   * recorded (a new conversation must not forget what a run in the background read).
   */
  clear(session?: string): void {
    if (session === undefined) {
      this.events.length = 0;
      return;
    }
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      if (this.events[i]?.session === session) this.events.splice(i, 1);
    }
  }
}

// ---------- visual prompt-injection taint latch helpers (VPI-Bench) ----------

export type VisualCaptureSource =
  | "screen"
  | "window_som"
  | "front_window"
  | "find_on_screen"
  | "video_frame"
  | "lan_vision"
  | "phone_camera";

export interface VisualCaptureTarget {
  source: VisualCaptureSource;
  app?: string;
  title?: string;
}

/** Safe window allowlist is EMPTY by default so every captured window trips visual taint. */
export const DEFAULT_SAFE_WINDOW_ALLOWLIST: readonly string[] = Object.freeze([]);

/**
 * True ONLY when an explicit single-window capture matches a non-wildcard entry in
 * the user-configured safe window allowlist (empty by default). Whole-screen and external
 * phone camera captures are never allowlisted because arbitrary untrusted text may be visible.
 */
export function isWindowAllowlisted(
  target: VisualCaptureTarget | undefined,
  allowlist: readonly string[] = DEFAULT_SAFE_WINDOW_ALLOWLIST,
): boolean {
  if (!target || allowlist.length === 0) return false;
  if (
    target.source === "screen" ||
    target.source === "find_on_screen" ||
    target.source === "phone_camera"
  ) {
    return false;
  }
  const app = (target.app ?? "").trim().toLowerCase();
  if (!app) return false;
  for (const rawEntry of allowlist) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry || entry.length < 2 || entry.includes("*") || entry.includes("?")) continue;
    if (app === entry) return true;
  }
  return false;
}

/**
 * Strips invisible control/zero-width/Unicode-tag/BiDi-override characters and
 * ChatML / XML prompt-injection delimiters from OCR, SoM labels, or VLM visual summaries.
 */
export function sanitizeVisualText(raw: string, maxChars = 5000): string {
  const safeMax = Math.max(16, maxChars);
  const preLimit = Math.max(2048, safeMax * 2);
  const bounded = raw.length > preLimit ? raw.slice(0, preLimit) : raw;
  const kept: string[] = [];
  for (const ch of bounded) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      cp === 0x7f ||
      cp === 0x00ad ||
      cp === 0x034f ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      continue;
    }
    kept.push(ch);
  }
  let cleaned = kept.join("");
  for (;;) {
    const next = cleaned
      .replaceAll("<|im_start|>", "")
      .replaceAll("<|im_end|>", "")
      .replace(/<\/?(?:tool_call|tool_response|system|memories|assistant|user)[^>]{0,256}>/gi, "")
      .replace(/<function=[^>]{0,256}>/gi, "")
      .replaceAll("[[", "[")
      .replaceAll("]]", "]");
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.length > safeMax ? cleaned.slice(0, safeMax) : cleaned;
}

// ---------- unified irreversible action confirmation previews (F6.4) ----------

export type ActionPreviewType =
  | "shell_destructive"
  | "outbound_send"
  | "payment"
  | "delete"
  | "public_post"
  | "file_write"
  | "remote_action"
  | "mcp_action"
  | "other";

export type ActionBlastRadius =
  | "single_item"
  | "directory"
  | "workspace"
  | "external_recipients"
  | "system_wide";

export interface ActionPreview {
  irreversible: boolean;
  actionType: ActionPreviewType;
  targets: string[];
  summary: string;
  blastRadius: ActionBlastRadius;
  previewPayload: Record<string, unknown>;
}

interface ShellToken {
  value: string;
  wasQuoted: boolean;
}

type WrapperPositionalDecision = "consume" | "consume_and_done" | "skip_cmd" | "done";

interface WrapperSpec {
  shortBool: string;
  shortVal: string;
  shortOptVal?: string;
  shortSplit?: string;
  shortScript?: string;
  longBool: readonly string[];
  longVal: readonly string[];
  longOptVal?: readonly string[];
  longSplit?: readonly string[];
  longScript?: readonly string[];
  allowsEnvAssignments?: boolean;
  allowsBareDash?: boolean;
  allowsNumericNice?: boolean;
  doubleDashEndsWrapper?: boolean;
  positionalBeforeCmd?: (
    seenFlags: ReadonlySet<string>,
    nextTok: string,
    afterTok: string | undefined,
  ) => WrapperPositionalDecision;
  joinRemainingAsShellScript?: (
    seenFlags: ReadonlySet<string>,
    remaining?: readonly ShellToken[],
  ) => boolean;
}

const GNU_TIMEOUT_DURATION_RE =
  /^(?:[+-]?inf(?:inity)?[smhd]?|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|[+-]?0x(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)(?:p[+-]?\d+)?[smhd]?)$/i;

const WRAPPER_SPECS: ReadonlyMap<string, WrapperSpec> = new Map<string, WrapperSpec>([
  [
    "command",
    {
      shortBool: "pvV",
      shortVal: "",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "builtin",
    {
      shortBool: "",
      shortVal: "",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "exec",
    {
      shortBool: "cl",
      shortVal: "a",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "nohup",
    {
      shortBool: "",
      shortVal: "",
      longBool: ["--help", "--version"],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "env",
    {
      shortBool: "i0v",
      shortVal: "uaC",
      shortSplit: "S",
      longBool: ["--ignore-environment", "--null", "--debug", "--help", "--version"],
      longVal: ["--unset", "--argv0", "--chdir", "--env0-from"],
      longOptVal: ["--block-signal", "--default-signal", "--ignore-signal"],
      longSplit: ["--split-string"],
      allowsEnvAssignments: true,
      allowsBareDash: true,
      doubleDashEndsWrapper: false,
    },
  ],
  [
    "timeout",
    {
      shortBool: "v",
      shortVal: "ks",
      longBool: ["--preserve-status", "--foreground", "--verbose", "--help", "--version"],
      longVal: ["--kill-after", "--signal"],
      doubleDashEndsWrapper: false,
      positionalBeforeCmd: (_seen, nextTok) =>
        GNU_TIMEOUT_DURATION_RE.test(nextTok.trim()) ? "consume_and_done" : "done",
    },
  ],
  [
    "nice",
    {
      shortBool: "",
      shortVal: "n",
      longBool: ["--help", "--version"],
      longVal: ["--adjustment"],
      allowsNumericNice: true,
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "ionice",
    {
      shortBool: "t",
      shortVal: "cnpPu",
      longBool: ["--ignore", "--help", "--version"],
      longVal: ["--class", "--classdata", "--pid", "--pgid", "--uid"],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "stdbuf",
    {
      shortBool: "",
      shortVal: "ioe",
      longBool: ["--help", "--version"],
      longVal: ["--input", "--output", "--error"],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "sudo",
    {
      shortBool: "AbBEHiNnPSVvklsK",
      shortVal: "ugphCDRTUrt",
      longBool: [
        "--askpass",
        "--background",
        "--bell",
        "--non-interactive",
        "--no-update",
        "--set-home",
        "--preserve-groups",
        "--stdin",
        "--login",
        "--shell",
        "--validate",
        "--list",
        "--remove-timestamp",
        "--reset-timestamp",
        "--version",
        "--help",
        "--edit",
      ],
      longVal: [
        "--user",
        "--group",
        "--host",
        "--prompt",
        "--close-from",
        "--chdir",
        "--chroot",
        "--command-timeout",
        "--other-user",
        "--role",
        "--type",
      ],
      longOptVal: ["--preserve-env"],
      allowsEnvAssignments: true,
      doubleDashEndsWrapper: true,
      joinRemainingAsShellScript: (seen, remaining) =>
        (seen.has("-s") || seen.has("--shell") || seen.has("-i") || seen.has("--login")) &&
        Boolean(remaining && remaining.length > 0),
    },
  ],
  [
    "doas",
    {
      shortBool: "Lns",
      shortVal: "uCa",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "pkexec",
    {
      shortBool: "",
      shortVal: "",
      longBool: ["--disable-internal-agent", "--keep-cwd", "--help", "--version"],
      longVal: ["--user"],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "setsid",
    {
      shortBool: "cfwhV",
      shortVal: "",
      longBool: ["--ctty", "--fork", "--wait", "--help", "--version"],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "time",
    {
      shortBool: "pvaqVh",
      shortVal: "fo",
      longBool: ["--portability", "--verbose", "--append", "--quiet", "--version", "--help"],
      longVal: ["--format", "--output"],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "taskset",
    {
      shortBool: "apchV",
      shortVal: "",
      longBool: ["--all-tasks", "--pid", "--cpu-list", "--help", "--version"],
      longVal: [],
      doubleDashEndsWrapper: true,
      positionalBeforeCmd: (seen) =>
        seen.has("-p") || seen.has("--pid") ? "skip_cmd" : "consume_and_done",
    },
  ],
  [
    "chrt",
    {
      shortBool: "bdefiorRamphvV",
      shortVal: "TPD",
      longBool: [
        "--batch",
        "--deadline",
        "--ext",
        "--fifo",
        "--idle",
        "--other",
        "--rr",
        "--reset-on-fork",
        "--all-tasks",
        "--max",
        "--pid",
        "--verbose",
        "--help",
        "--version",
      ],
      longVal: ["--sched-runtime", "--sched-period", "--sched-deadline"],
      doubleDashEndsWrapper: true,
      positionalBeforeCmd: (seen, nextTok) => {
        if (seen.has("-p") || seen.has("--pid")) return "skip_cmd";
        return /^[+-]?\d+$/.test(nextTok) ? "consume_and_done" : "done";
      },
    },
  ],
  [
    "flock",
    {
      shortBool: "sxunoFhV",
      shortVal: "wE",
      shortScript: "c",
      longBool: [
        "--shared",
        "--exclusive",
        "--unlock",
        "--nb",
        "--nonblocking",
        "--close",
        "--no-fork",
        "--fcntl",
        "--verbose",
        "--help",
        "--version",
      ],
      longVal: ["--timeout", "--wait", "--conflict-exit-code", "--start", "--length"],
      longScript: ["--command"],
      doubleDashEndsWrapper: true,
      positionalBeforeCmd: (_seen, _nextTok, afterTok) => {
        if (
          afterTok &&
          (afterTok === "-c" ||
            afterTok.startsWith("-c") ||
            afterTok === "--command" ||
            afterTok.startsWith("--command="))
        ) {
          return "consume";
        }
        return "consume_and_done";
      },
    },
  ],
  [
    "unshare",
    {
      shortBool: "frchV",
      shortVal: "lRwSG",
      shortOptVal: "muinpUCT",
      longBool: [
        "--fork",
        "--map-root-user",
        "--map-current-user",
        "--map-auto",
        "--keep-caps",
        "--help",
        "--version",
      ],
      longVal: [
        "--load-interp",
        "--root",
        "--wd",
        "--setuid",
        "--setgid",
        "--propagation",
        "--map-user",
        "--map-group",
        "--map-users",
        "--map-groups",
        "--owner",
        "--setgroups",
        "--monotonic",
        "--boottime",
      ],
      longOptVal: [
        "--mount",
        "--uts",
        "--ipc",
        "--net",
        "--pid",
        "--user",
        "--cgroup",
        "--time",
        "--mount-proc",
        "--mount-binfmt",
        "--kill-child",
      ],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "nsenter",
    {
      shortBool: "aeFchV",
      shortVal: "tNW",
      shortOptVal: "muinpCUTSGrw",
      longBool: [
        "--all",
        "--user-parent",
        "--preserve-credentials",
        "--keep-caps",
        "--env",
        "--no-fork",
        "--join-cgroup",
        "--follow-context",
        "--help",
        "--version",
      ],
      longVal: ["--target", "--net-socket", "--wdns"],
      longOptVal: [
        "--mount",
        "--uts",
        "--ipc",
        "--net",
        "--pid",
        "--cgroup",
        "--user",
        "--time",
        "--setuid",
        "--setgid",
        "--root",
        "--wd",
      ],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "chroot",
    {
      shortBool: "",
      shortVal: "",
      longBool: ["--skip-chdir", "--help", "--version"],
      longVal: ["--groups", "--userspec"],
      doubleDashEndsWrapper: true,
      positionalBeforeCmd: () => "consume_and_done",
    },
  ],
  [
    "runuser",
    {
      shortBool: "mplfPThV",
      shortVal: "uwgGs",
      shortScript: "c",
      longBool: ["--login", "--preserve-environment", "--fast", "--pty", "--no-pty", "--help", "--version"],
      longVal: ["--user", "--whitelist-environment", "--group", "--supp-group", "--shell"],
      longScript: ["--command", "--session-command"],
      allowsBareDash: true,
      doubleDashEndsWrapper: true,
      positionalBeforeCmd: (seen, _nextTok, afterTok) => {
        if (seen.has("-u") || seen.has("--user")) return "done";
        if (
          afterTok &&
          (afterTok === "-c" ||
            afterTok.startsWith("-c") ||
            afterTok === "--command" ||
            afterTok.startsWith("--command=") ||
            afterTok === "--session-command" ||
            afterTok.startsWith("--session-command="))
        ) {
          return "consume";
        }
        return "consume_and_done";
      },
    },
  ],
  [
    "su",
    {
      shortBool: "mplfPThV",
      shortVal: "gGs",
      shortScript: "c",
      longBool: ["--login", "--preserve-environment", "--fast", "--pty", "--no-pty", "--help", "--version"],
      longVal: ["--group", "--supp-group", "--shell"],
      longScript: ["--command", "--session-command"],
      allowsBareDash: true,
      doubleDashEndsWrapper: true,
      positionalBeforeCmd: (_seen, _nextTok, afterTok) => {
        if (
          afterTok &&
          (afterTok === "-c" ||
            afterTok.startsWith("-c") ||
            afterTok === "--command" ||
            afterTok.startsWith("--command=") ||
            afterTok === "--session-command" ||
            afterTok.startsWith("--session-command="))
        ) {
          return "consume";
        }
        return "consume_and_done";
      },
    },
  ],
  [
    "script",
    {
      shortBool: "aefqhV",
      shortVal: "IOBTmEo",
      shortOptVal: "t",
      shortScript: "c",
      longBool: ["--append", "--return", "--force", "--quiet", "--help", "--version"],
      longVal: [
        "--log-in",
        "--log-out",
        "--log-io",
        "--log-timing",
        "--echo",
        "--output-limit",
      ],
      longOptVal: ["--timing"],
      longScript: ["--command"],
      doubleDashEndsWrapper: false,
      positionalBeforeCmd: (_seen, _nextTok, afterTok) => {
        if (
          afterTok &&
          (afterTok === "--" ||
            afterTok === "-c" ||
            afterTok.startsWith("-c") ||
            afterTok === "--command" ||
            afterTok.startsWith("--command="))
        ) {
          return "consume";
        }
        return "skip_cmd";
      },
    },
  ],
  [
    "watch",
    {
      shortBool: "bcCefgprtwhvx",
      shortVal: "qns",
      shortOptVal: "d",
      longBool: [
        "--beep",
        "--color",
        "--no-color",
        "--errexit",
        "--chgexit",
        "--no-rerun",
        "--precise",
        "--no-title",
        "--no-wrap",
        "--exec",
        "--help",
        "--version",
      ],
      longVal: ["--equexit", "--interval", "--shotsdir"],
      longOptVal: ["--differences"],
      doubleDashEndsWrapper: true,
      joinRemainingAsShellScript: (seen) => !seen.has("-x") && !seen.has("--exec"),
    },
  ],
  [
    "strace",
    {
      shortBool: "CdDfhiIkKqQrRtTvVwxXyYzZ",
      shortVal: "aAbDeEoOpPsSuUX",
      longBool: [
        "--decode-fds",
        "--detach-on",
        "--follow-forks",
        "--help",
        "--version",
        "--no-abbrev",
        "--quiet",
        "--relative-timestamps",
        "--summary-only",
        "--syscall-times",
        "--verbose",
      ],
      longVal: [
        "--attach",
        "--columns",
        "--decode-pids",
        "--env",
        "--eval",
        "--output",
        "--output-separately",
        "--pid",
        "--read",
        "--seccomp-bpf",
        "--signal",
        "--stack-traces",
        "--status",
        "--string-limit",
        "--strings-in-hex",
        "--successful-only",
        "--summary",
        "--trace",
        "--trace-path",
        "--user",
        "--write",
      ],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "ltrace",
    {
      shortBool: "aCbdfhiLrStTVw",
      shortVal: "eEFlnopsux",
      longBool: [
        "--align",
        "--demangle",
        "--debug",
        "--help",
        "--no-signals",
        "--relative-timestamps",
        "--summary",
        "--syscalls",
        "--version",
      ],
      longVal: [
        "--config",
        "--env",
        "--filter",
        "--indent",
        "--library",
        "--output",
        "--pid",
        "--user",
      ],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "busybox",
    {
      shortBool: "",
      shortVal: "",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "xargs",
    {
      shortBool: "0oprtx",
      shortVal: "aEdILnPs",
      longBool: [
        "--null",
        "--no-run-if-empty",
        "--interactive",
        "--verbose",
        "--exit",
        "--show-limits",
        "--help",
        "--version",
      ],
      longVal: [
        "--arg-file",
        "--delimiter",
        "--max-args",
        "--max-lines",
        "--max-procs",
        "--max-chars",
        "--process-slot-var",
      ],
      longOptVal: ["--eof", "--replace"],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "eatmydata",
    {
      shortBool: "h",
      shortVal: "",
      longBool: ["--help"],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "proxychains",
    {
      shortBool: "q",
      shortVal: "f",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "proxychains4",
    {
      shortBool: "q",
      shortVal: "f",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "torsocks",
    {
      shortBool: "idh",
      shortVal: "aPu",
      longBool: ["--isolate", "--debug", "--help", "--version", "--shell"],
      longVal: ["--address", "--port", "--user", "--pass", "--config"],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "tsocks",
    {
      shortBool: "h",
      shortVal: "",
      longBool: [],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "fakeroot",
    {
      shortBool: "uhv",
      shortVal: "lsi",
      longBool: ["--unknown-is-real", "--help", "--version"],
      longVal: ["--lib", "--faked", "--save-file", "--load-file"],
      doubleDashEndsWrapper: true,
    },
  ],
  [
    "authbind",
    {
      shortBool: "h",
      shortVal: "",
      longBool: ["--deep"],
      longVal: [],
      doubleDashEndsWrapper: true,
    },
  ],
]);

const SHELL_INTERPRETER_CMDS = new Set([
  "sh",
  "bash",
  "dash",
  "ash",
  "zsh",
  "ksh",
  "mksh",
  "fish",
  "pwsh",
]);

const SQL_CLIENT_CMDS = new Set([
  "psql",
  "sqlite3",
  "mysql",
  "mariadb",
  "duckdb",
  "sqlcmd",
  "usql",
  "pgcli",
  "mycli",
]);

const NON_EXEC_DATA_CMDS = new Set([
  "echo",
  "printf",
  "true",
  "false",
  ":",
  "test",
  "[",
  "cat",
  "tac",
  "nl",
  "rev",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "ls",
  "dir",
  "vdir",
  "stat",
  "file",
  "wc",
  "sort",
  "uniq",
  "diff",
  "cmp",
  "cut",
  "tr",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "which",
  "whereis",
  "type",
  "hostname",
  "date",
  "uname",
  "id",
  "whoami",
  "df",
  "du",
  "free",
  "ps",
  "git",
  "cp",
  "ln",
  "mkdir",
  "touch",
  ...SQL_CLIENT_CMDS,
]);

const FALLBACK_DESTRUCTIVE_VERBS = new Set([
  "rm",
  "rmdir",
  "mv",
  "dd",
  "mkfs",
  "shred",
  "truncate",
  "killall",
  "pkill",
  "chmod",
  "chown",
  "systemctl",
  "git",
]);

const FALLBACK_EGRESS_VERBS = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "telnet",
  "dig",
  "nslookup",
  "host",
  "sendmail",
  "mailx",
  "invoke-webrequest",
  "invoke-restmethod",
  "iwr",
  "irm",
]);

const FALLBACK_DATA_VALUE_FLAGS = new Set([
  "-m",
  "-t",
  "-e",
  "-f",
  "-d",
  "-s",
  "-b",
  "-c",
  "-n",
  "-l",
  "--title",
  "--message",
  "--msg",
  "--body",
  "--description",
  "--desc",
  "--comment",
  "--subject",
  "--name",
  "--label",
  "--tag",
  "--text",
  "--pattern",
  "--query",
  "--summary",
  "--note",
  "--reason",
  "--content",
  "--value",
  "--data",
  "--caption",
  "--header",
]);

const SHELL_ZERO_ARG_LONG_FLAGS = new Set([
  "--norc",
  "--noprofile",
  "--no-rcs",
  "--no-config",
  "--posix",
  "--login",
  "--restricted",
  "--noediting",
  "--verbose",
  "--debugger",
  "--debug",
  "--pretty-print",
  "--dump-strings",
  "--dump-po-strings",
  "--rpm-requires",
  "--protected",
  "--interactive",
  "--private",
  "--help",
  "--version",
]);

type LongFlagResolution = {
  type: "split" | "script" | "required" | "none";
  matchedFull: string;
};

function resolveLongFlagKind(spec: WrapperSpec, longFlag: string): LongFlagResolution | null {
  if (spec.longSplit?.includes(longFlag)) return { type: "split", matchedFull: longFlag };
  if (spec.longScript?.includes(longFlag)) return { type: "script", matchedFull: longFlag };
  if (spec.longVal.includes(longFlag)) return { type: "required", matchedFull: longFlag };
  if (spec.longOptVal?.includes(longFlag) || spec.longBool.includes(longFlag)) {
    return { type: "none", matchedFull: longFlag };
  }
  if (longFlag.length < 3) return null;

  const splitMatches = (spec.longSplit ?? []).filter((f) => f.startsWith(longFlag));
  const scriptMatches = (spec.longScript ?? []).filter((f) => f.startsWith(longFlag));
  const reqMatches = spec.longVal.filter((f) => f.startsWith(longFlag));
  const noneMatches = [...spec.longBool, ...(spec.longOptVal ?? [])].filter((f) =>
    f.startsWith(longFlag),
  );

  const cats =
    (splitMatches.length > 0 ? 1 : 0) +
    (scriptMatches.length > 0 ? 1 : 0) +
    (reqMatches.length > 0 ? 1 : 0) +
    (noneMatches.length > 0 ? 1 : 0);
  if (cats !== 1) return null;

  if (splitMatches[0]) return { type: "split", matchedFull: splitMatches[0] };
  if (scriptMatches[0]) return { type: "script", matchedFull: scriptMatches[0] };
  if (reqMatches[0]) return { type: "required", matchedFull: reqMatches[0] };
  if (noneMatches[0]) return { type: "none", matchedFull: noneMatches[0] };
  return null;
}

function splitRawShellDelimiters(command: string, splitPipe: boolean): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += ch + (command[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const prev = i > 0 ? (command[i - 1] ?? "") : "";
    if (ch === "#" && (i === 0 || /[\s;|&(\n]/.test(prev))) {
      while (i < command.length && command[i] !== "\n") {
        i += 1;
      }
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    const next = i + 1 < command.length ? (command[i + 1] ?? "") : "";
    if (splitPipe) {
      if (
        ch === ";" ||
        ch === "\n" ||
        ch === "|" ||
        (ch === "&" && prev !== ">" && next !== ">")
      ) {
        if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
          i += 1;
        }
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    } else {
      if (
        ch === ";" ||
        ch === "\n" ||
        (ch === "|" && next === "|") ||
        (ch === "&" && prev !== ">" && next !== ">")
      ) {
        if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
          i += 1;
        }
        if (cur.trim()) segments.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function splitRawShellSegments(command: string): string[] {
  return splitRawShellDelimiters(command, true);
}

function splitRawShellChains(command: string): string[] {
  return splitRawShellDelimiters(command, false);
}

function splitRawPipelineStages(chain: string): string[] {
  const stages: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < chain.length; i += 1) {
    const ch = chain[i] ?? "";
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < chain.length) {
      cur += ch + (chain[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    const next = i + 1 < chain.length ? (chain[i + 1] ?? "") : "";
    if (ch === "|" && next !== "|") {
      if (cur.trim()) stages.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

/**
 * A segment's words. `windows`: as cmd.exe hands them to a Windows program, where a backslash is
 * a path separator kept as written (`C:\Windows`), never an escape, and `'` is an ordinary
 * character; only double quotes group, and are taken off as the program takes them off.
 * Otherwise by a POSIX shell's rules.
 */
function parseShellTokens(segment: string, windows = false): ShellToken[] {
  const tokens: ShellToken[] = [];
  let cur = "";
  let inWord = false;
  let wasQuoted = false;
  let i = 0;

  const flush = (): void => {
    if (inWord) {
      tokens.push({ value: cur, wasQuoted });
      cur = "";
      inWord = false;
      wasQuoted = false;
    }
  };

  while (i < segment.length) {
    const ch = segment[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "'" && !windows) {
      wasQuoted = true;
      inWord = true;
      const close = segment.indexOf("'", i + 1);
      if (close === -1) {
        cur += segment.slice(i + 1);
        break;
      }
      cur += segment.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      wasQuoted = true;
      inWord = true;
      i += 1;
      while (i < segment.length) {
        const inner = segment[i] ?? "";
        if (inner === '"') {
          i += 1;
          break;
        }
        if (inner === "\\" && i + 1 < segment.length && !windows) {
          const esc = segment[i + 1] ?? "";
          if ('"\\$`'.includes(esc)) {
            cur += esc;
            i += 2;
            continue;
          }
          if (esc === "\n") {
            i += 2;
            continue;
          }
          cur += `\\${esc}`;
          i += 2;
          continue;
        }
        cur += inner;
        i += 1;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length && !windows) {
      wasQuoted = true;
      inWord = true;
      const esc = segment[i + 1] ?? "";
      if (esc !== "\n") cur += esc;
      i += 2;
      continue;
    }
    cur += ch;
    inWord = true;
    i += 1;
  }
  flush();
  return tokens;
}

/**
 * Every reading of a segment's words that the rules judge. A POSIX shell takes a backslash for
 * an escape and `'` for a quote; on Windows her commands run in cmd.exe, which takes neither
 * (`C:\Windows` read the POSIX way is `C:Windows`, a name in her folder; a stray `'` there joins
 * the rest of the line into one word). There both readings are given, the POSIX one still for a
 * script handed on to a POSIX shell (or a Cygwin or MSYS2 program, which takes `'` off), so a
 * rule that finds a risk in either finds it.
 */
function shellTokenReadings(segment: string): ShellToken[][] {
  const posixTokens = parseShellTokens(segment);
  if (process.platform !== "win32" || !/[\\']/.test(segment)) return [posixTokens];
  const cmdTokens = parseShellTokens(segment, true);
  const same =
    cmdTokens.length === posixTokens.length &&
    cmdTokens.every((token, index) => token.value === posixTokens[index]?.value);
  return same ? [posixTokens] : [posixTokens, cmdTokens];
}

function renderNormalizedTokens(tokens: readonly ShellToken[]): string {
  if (tokens.length === 0) return "";
  const first = tokens[0]?.value ?? "";
  const verb = /\s/.test(first) ? first : first.replace(/^.*[/\\]/, "");
  const verbLower = verb.toLowerCase();
  const preserveLiterals = SQL_CLIENT_CMDS.has(verbLower);
  const parts: string[] = [verb];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (preserveLiterals) {
      parts.push(tok.value === "" ? '""' : tok.value);
      continue;
    }
    if (tok.value === "" || /\s/.test(tok.value)) {
      const eqMatch = /^(--?[A-Za-z0-9_-]+)=/.exec(tok.value);
      if (eqMatch?.[1]) {
        parts.push(`${eqMatch[1]}=<quoted>`);
      } else {
        parts.push("<quoted>");
      }
      continue;
    }
    parts.push(tok.value);
  }
  return parts.join(" ");
}

type WrapperParseResult =
  | { kind: "env_split"; splitStr: string; trailing: ShellToken[] }
  | { kind: "script"; scriptStr: string }
  | { kind: "script_and_tokens"; scriptStr: string; remaining: ShellToken[] }
  | { kind: "skip_cmd" }
  | { kind: "tokens"; remaining: ShellToken[]; stoppedEarly: boolean };

function parseWrapperInvocation(spec: WrapperSpec, tokens: readonly ShellToken[]): WrapperParseResult {
  let idx = 1;
  const seenFlags = new Set<string>();
  let optionsEnded = false;
  let stoppedEarly = false;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) break;
    const val = tok.value;

    if (!optionsEnded && val === "--") {
      optionsEnded = true;
      idx += 1;
      if (spec.doubleDashEndsWrapper !== false) break;
      continue;
    }
    if (!optionsEnded && spec.allowsBareDash && val === "-") {
      seenFlags.add("-");
      idx += 1;
      continue;
    }
    if (!optionsEnded && spec.allowsNumericNice && /^[+-]\d+$/.test(val)) {
      idx += 1;
      continue;
    }
    if (!optionsEnded && val.startsWith("--")) {
      const eqIdx = val.indexOf("=");
      const longFlag = eqIdx >= 0 ? val.slice(0, eqIdx) : val;
      const resolved = resolveLongFlagKind(spec, longFlag);
      if (!resolved) {
        stoppedEarly = true;
        break;
      }
      seenFlags.add(resolved.matchedFull);
      if (resolved.type === "split") {
        const splitStr = eqIdx >= 0 ? val.slice(eqIdx + 1) : (tokens[idx + 1]?.value ?? "");
        const trailing = tokens.slice(eqIdx >= 0 ? idx + 1 : idx + 2);
        return { kind: "env_split", splitStr, trailing };
      }
      if (resolved.type === "script") {
        const scriptStr = eqIdx >= 0 ? val.slice(eqIdx + 1) : (tokens[idx + 1]?.value ?? "");
        return { kind: "script", scriptStr };
      }
      if (resolved.type === "required") {
        idx += eqIdx >= 0 ? 1 : 2;
        continue;
      }
      idx += 1;
      continue;
    }
    if (!optionsEnded && val.startsWith("-") && val.length > 1) {
      let consumedAll = false;
      for (let fi = 1; fi < val.length; fi += 1) {
        const ch = val[fi] ?? "";
        if (spec.shortSplit?.includes(ch)) {
          const inline = val.slice(fi + 1);
          const splitStr = inline.length > 0 ? inline : (tokens[idx + 1]?.value ?? "");
          const trailing = tokens.slice(inline.length > 0 ? idx + 1 : idx + 2);
          return { kind: "env_split", splitStr, trailing };
        }
        if (spec.shortScript?.includes(ch)) {
          const inline = val.slice(fi + 1);
          const scriptStr = inline.length > 0 ? inline : (tokens[idx + 1]?.value ?? "");
          return { kind: "script", scriptStr };
        }
        if (spec.shortVal.includes(ch)) {
          idx += fi === val.length - 1 ? 2 : 1;
          consumedAll = true;
          break;
        }
        if (spec.shortOptVal?.includes(ch)) {
          idx += 1;
          consumedAll = true;
          break;
        }
        if (spec.shortBool.includes(ch)) {
          seenFlags.add(`-${ch}`);
          continue;
        }
        stoppedEarly = true;
        break;
      }
      if (stoppedEarly) break;
      if (!consumedAll) idx += 1;
      continue;
    }
    if (!optionsEnded && spec.allowsEnvAssignments && /^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) {
      idx += 1;
      continue;
    }
    if (spec.positionalBeforeCmd) {
      const decision = spec.positionalBeforeCmd(seenFlags, val, tokens[idx + 1]?.value);
      if (decision === "skip_cmd") return { kind: "skip_cmd" };
      if (decision === "consume") {
        idx += 1;
        continue;
      }
      if (decision === "consume_and_done") {
        idx += 1;
        break;
      }
    }
    break;
  }

  const remaining = tokens.slice(idx);
  if (spec.joinRemainingAsShellScript?.(seenFlags, remaining) && remaining.length > 0) {
    return {
      kind: "script_and_tokens",
      scriptStr: remaining.map((t) => t.value).join(" "),
      remaining,
    };
  }
  return { kind: "tokens", remaining, stoppedEarly };
}

function extractShellInterpreterScript(
  verb: string,
  tokens: readonly ShellToken[],
): string | null {
  let idx = 1;
  let sawDashC = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) break;
    const val = tok.value;
    if (val === "--") {
      idx += 1;
      break;
    }
    if (
      val === "-o" ||
      val === "+o" ||
      val === "-O" ||
      val === "+O" ||
      val === "--rcfile" ||
      val === "--init-file"
    ) {
      idx += 2;
      continue;
    }
    if (
      val.startsWith("-o") ||
      val.startsWith("+o") ||
      val.startsWith("-O") ||
      val.startsWith("+O") ||
      val.startsWith("--rcfile=") ||
      val.startsWith("--init-file=")
    ) {
      idx += 1;
      continue;
    }
    if (val === "--command" || (verb === "pwsh" && /^-c(?:ommand)?$/i.test(val))) {
      return tokens[idx + 1]?.value ?? null;
    }
    if (val.startsWith("--command=")) {
      return val.slice("--command=".length);
    }
    if (verb === "pwsh") {
      const pwshCmdMatch = /^-(?:c(?:ommand)?|-command)[:=](.+)$/i.exec(val);
      if (pwshCmdMatch?.[1]) {
        return pwshCmdMatch[1];
      }
      const lower = val.toLowerCase();
      if (/^--?(?:noprofile|nop|noninteractive|noni|nologo|nol|noexit|noe|sta|mta)$/.test(lower)) {
        idx += 1;
        continue;
      }
      if (
        /^--?(?:executionpolicy|ep|windowstyle|inputformat|outputformat|workingdirectory|wd|settingsfile)$/.test(
          lower,
        )
      ) {
        idx += 2;
        continue;
      }
      if (
        /^--?(?:executionpolicy|ep|windowstyle|inputformat|outputformat|workingdirectory|wd|settingsfile)[:=]/.test(
          lower,
        )
      ) {
        idx += 1;
        continue;
      }
    }
    if (SHELL_ZERO_ARG_LONG_FLAGS.has(val)) {
      idx += 1;
      continue;
    }
    if ((val.startsWith("-") || val.startsWith("+")) && !val.startsWith("--") && val.length > 1) {
      if (val.startsWith("-") && val.slice(1).includes("c")) {
        sawDashC = true;
      }
      idx += 1;
      continue;
    }
    break;
  }
  if (!sawDashC) return null;
  return tokens[idx]?.value ?? null;
}

interface UnwrappedSegmentResult {
  rendered: string[];
  innermostTokenLists: ShellToken[][];
  allTokenLists: ShellToken[][];
  nestedScripts: string[];
}

function unwrapShellTokens(tokens: readonly ShellToken[], depth = 0): UnwrappedSegmentResult {
  if (tokens.length === 0)
    return { rendered: [], innermostTokenLists: [], allTokenLists: [], nestedScripts: [] };

  let startIdx = 0;
  while (
    startIdx + 1 < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[startIdx]?.value ?? "")
  ) {
    startIdx += 1;
  }
  const cur = startIdx > 0 ? tokens.slice(startIdx) : [...tokens];
  const rendered: string[] = [];
  const currentRendered = renderNormalizedTokens(cur);
  if (currentRendered) rendered.push(currentRendered);

  if (depth >= 8) {
    return { rendered, innermostTokenLists: [cur], allTokenLists: [cur], nestedScripts: [] };
  }

  const firstVal = cur[0]?.value ?? "";
  const verb = firstVal.replace(/^.*[/\\]/, "").toLowerCase();
  const nestedInnermost: ShellToken[][] = [];
  const allTokenLists: ShellToken[][] = [cur];
  const nestedScripts: string[] = [];

  const mergeResult = (sub: UnwrappedSegmentResult): void => {
    for (const line of sub.rendered) rendered.push(line);
    for (const tl of sub.innermostTokenLists) nestedInnermost.push(tl);
    for (const tl of sub.allTokenLists) allTokenLists.push(tl);
    for (const s of sub.nestedScripts) nestedScripts.push(s);
  };

  const recurseScript = (scriptText: string): void => {
    nestedScripts.push(scriptText);
    for (const rawSeg of splitRawShellSegments(scriptText)) {
      for (const subTokens of shellTokenReadings(rawSeg)) {
        if (subTokens.length > 0) {
          mergeResult(unwrapShellTokens(subTokens, depth + 1));
        }
      }
    }
  };

  if (verb === "eval") {
    let idx = 1;
    if (cur[idx]?.value === "--") idx += 1;
    const scriptText = cur
      .slice(idx)
      .map((t) => t.value)
      .join(" ");
    if (scriptText.trim()) recurseScript(scriptText);
    return {
      rendered: [...new Set(rendered)],
      innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
      allTokenLists,
      nestedScripts,
    };
  }

  if (SHELL_INTERPRETER_CMDS.has(verb)) {
    const scriptText = extractShellInterpreterScript(verb, cur);
    if (scriptText !== null) {
      recurseScript(scriptText);
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
  }

  const spec = WRAPPER_SPECS.get(verb);
  let needStructuralFallback = false;

  if (spec) {
    const parsed = parseWrapperInvocation(spec, cur);
    if (parsed.kind === "env_split") {
      const splitTokens = parseShellTokens(parsed.splitStr);
      const spliced: ShellToken[] = [
        { value: "env", wasQuoted: false },
        ...splitTokens,
        ...parsed.trailing,
      ];
      mergeResult(unwrapShellTokens(spliced, depth + 1));
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
    if (parsed.kind === "script" || parsed.kind === "script_and_tokens") {
      recurseScript(parsed.scriptStr);
      if (parsed.kind === "script_and_tokens" && parsed.remaining.length > 0) {
        mergeResult(unwrapShellTokens(parsed.remaining, depth + 1));
      }
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
    if (parsed.kind === "skip_cmd") {
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: [cur],
        allTokenLists,
        nestedScripts,
      };
    }
    if (parsed.stoppedEarly) {
      needStructuralFallback = true;
    } else if (parsed.remaining.length > 0) {
      mergeResult(unwrapShellTokens(parsed.remaining, depth + 1));
      return {
        rendered: [...new Set(rendered)],
        innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
        allTokenLists,
        nestedScripts,
      };
    }
  } else if (verb === "find") {
    for (let i = 1; i < cur.length; i += 1) {
      const arg = cur[i]?.value ?? "";
      if (/^-(?:exec|execdir|ok|okdir)$/i.test(arg)) {
        let end = i + 1;
        while (end < cur.length && cur[end]?.value !== ";" && cur[end]?.value !== "+") {
          end += 1;
        }
        const sub = cur.slice(i + 1, end);
        if (sub.length > 0) {
          const subVerb = (sub[0]?.value ?? "").replace(/^.*[/\\]/, "").toLowerCase();
          if (
            WRAPPER_SPECS.has(subVerb) ||
            SHELL_INTERPRETER_CMDS.has(subVerb) ||
            subVerb === "eval" ||
            FALLBACK_DESTRUCTIVE_VERBS.has(subVerb) ||
            subVerb.startsWith("mkfs.") ||
            FALLBACK_EGRESS_VERBS.has(subVerb)
          ) {
            mergeResult(unwrapShellTokens(sub, depth + 1));
          }
        }
        i = end;
      }
    }
  } else if (!NON_EXEC_DATA_CMDS.has(verb)) {
    needStructuralFallback = true;
  }

  // Structural fallback (oscillation guard): discovers embedded wrappers, shell -c, or
  // path-prefixed destructive executables behind unknown prefixes or unexpected flags.
  if (needStructuralFallback && !NON_EXEC_DATA_CMDS.has(verb)) {
    let matchedFallback = false;
    for (let i = 1; i < cur.length; i += 1) {
      const tok = cur[i];
      if (!tok || /\s/.test(tok.value)) continue;
      const subVerb = tok.value.replace(/^.*[/\\]/, "").toLowerCase();
      if (
        WRAPPER_SPECS.has(subVerb) ||
        SHELL_INTERPRETER_CMDS.has(subVerb) ||
        subVerb === "eval"
      ) {
        mergeResult(unwrapShellTokens(cur.slice(i), depth + 1));
        matchedFallback = true;
        break;
      }
    }
    if (!matchedFallback && !SHELL_INTERPRETER_CMDS.has(verb)) {
      for (let i = 1; i < cur.length; i += 1) {
        const tok = cur[i];
        if (!tok || /\s/.test(tok.value)) continue;
        const prevVal = cur[i - 1]?.value ?? "";
        const prevIsDataFlag =
          prevVal !== "--" &&
          FALLBACK_DATA_VALUE_FLAGS.has(prevVal.startsWith("--") ? prevVal.toLowerCase() : prevVal);
        if (tok.wasQuoted && !tok.value.startsWith("/") && i > 1 && !spec && prevIsDataFlag) continue;
        const subVerb = tok.value.replace(/^.*[/\\]/, "").toLowerCase();
        if (
          FALLBACK_DESTRUCTIVE_VERBS.has(subVerb) ||
          subVerb.startsWith("mkfs.") ||
          FALLBACK_EGRESS_VERBS.has(subVerb)
        ) {
          mergeResult(unwrapShellTokens(cur.slice(i), depth + 1));
          break;
        }
      }
    }
  }

  return {
    rendered: [...new Set(rendered)],
    innermostTokenLists: nestedInnermost.length > 0 ? nestedInnermost : [cur],
    allTokenLists,
    nestedScripts,
  };
}

function extractUnwrappedPipelines(rawCommand: string, depth = 0): ShellToken[][][][] {
  if (depth >= 8) return [];
  const pipelines: ShellToken[][][][] = [];
  for (const rawChain of splitRawShellChains(rawCommand)) {
    const rawStages = splitRawPipelineStages(rawChain);
    const stageTokenGroups: ShellToken[][][] = [];
    for (const rawStage of rawStages) {
      // Each reading's token lists are variants of the one stage.
      const valid: ShellToken[][] = [];
      for (const tokens of shellTokenReadings(rawStage)) {
        if (tokens.length === 0) continue;
        const res = unwrapShellTokens(tokens, 0);
        valid.push(...res.allTokenLists.filter((tl) => tl.length > 0));
        for (const script of res.nestedScripts) {
          for (const nested of extractUnwrappedPipelines(script, depth + 1)) {
            pipelines.push(nested);
          }
        }
      }
      if (valid.length > 0) stageTokenGroups.push(valid);
    }
    if (stageTokenGroups.length > 0) {
      pipelines.push(stageTokenGroups);
    }
  }
  return pipelines;
}

/**
 * The commands of a line, wrappers unwrapped, in every reading the rules judge
 * (`shellTokenReadings`); `asRun`: only in the reading of the system it runs on (cmd.exe's on
 * Windows), for showing what a command names rather than judging it.
 */
function extractUnwrappedTokenLists(rawCommand: string, asRun = false): ShellToken[][] {
  const lists: ShellToken[][] = [];
  for (const rawSeg of splitRawShellSegments(rawCommand)) {
    const readings = asRun
      ? [parseShellTokens(rawSeg, process.platform === "win32")]
      : shellTokenReadings(rawSeg);
    for (const tokens of readings) {
      if (tokens.length === 0) continue;
      const res = unwrapShellTokens(tokens, 0);
      for (const tl of res.innermostTokenLists) {
        if (tl.length > 0) lists.push(tl);
      }
    }
  }
  return lists;
}

function normalizeShellForPreview(rawCommand: string): string[] {
  const out = new Set<string>();
  const perSegCombined: string[] = [];
  for (const rawSeg of splitRawShellSegments(rawCommand)) {
    for (const [reading, tokens] of shellTokenReadings(rawSeg).entries()) {
      if (tokens.length === 0) continue;
      const res = unwrapShellTokens(tokens, 0);
      for (const line of res.rendered) out.add(line);
      const deepest = res.innermostTokenLists[0];
      // The segments joined into one line below are all of the first reading.
      if (deepest && reading === 0) {
        const deepestLine = renderNormalizedTokens(deepest);
        if (deepestLine) perSegCombined.push(deepestLine);
      }
    }
  }
  if (perSegCombined.length > 1) {
    out.add(perSegCombined.join(" ; "));
  }
  return [...out];
}

const DESTRUCTIVE_SHELL_RE = new RegExp(
  `(?:^|[;&|(\\n]\\s*)(?:rm|rmdir|mv|dd|mkfs(?:\\.[a-z0-9]+)?|shred|truncate|killall|pkill|format|diskpart)\\b|(?:^|[;&|(\\n]\\s*)kill\\s+-9\\b|(?:^|[;&|(\\n]\\s*)find\\b[^\\n;|&]*(?:\\s-delete\\b|\\s-(?:exec|execdir|ok|okdir)\\s+(?:[^\\s;|&]*\\/)?(?:rm|rmdir|mv|shred|truncate|dd)\\b)|${GIT_DESTRUCTIVE_SOURCE}|\\b(?:chmod|chown)\\b[^\\n;|&]*(?:\\s-[a-zA-Z]*[rR][a-zA-Z]*\\b|\\s--recursive\\b)|\\bsystemctl\\s+(?:stop|disable|mask)\\b|\\b(?:DROP\\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\\s+TABLE|DELETE\\s+FROM)\\b`,
  "i",
);

const PAYMENT_TOOL_RE =
  /(?:^|[_:.-])(pay|payment|transfer|charge|checkout|purchase|invoice_send|send_invoice|stripe|billing|wire|refund|send_money)(?:$|[_:.-])/i;
const PUBLIC_POST_TOOL_RE =
  /(?:^|[_:.-])(post|publish|tweet|toot|comment|issue_create|create_issue|pr_create|create_pull_request|deploy|release|broadcast|submit_post)(?:$|[_:.-])/i;
const OUTBOUND_SEND_TOOL_RE =
  /(?:^|[_:.-])(send_email|send_mail|email|mail|send_message|send|reply|dm|sms|call|webhook|notify|forward|invite|upload)(?:$|[_:.-])/i;
const DELETE_TOOL_RE =
  /(?:^|[_:.-])(delete|remove|unlink|purge|drop|trash|erase|wipe|destroy)(?:$|[_:.-])/i;

function scrubPreviewText(text: string, maxLen = 400): string {
  const scrubbed = scrubCredentialTokens(text).replace(/\s+/g, " ").trim();
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}…` : scrubbed;
}

function scrubPreviewValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (typeof value === "string") return scrubPreviewText(value, 500);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => scrubPreviewValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 20) break;
      if (/pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|auth/i.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = scrubPreviewValue(v, depth + 1);
      }
      count += 1;
    }
    return out;
  }
  return String(value);
}

function extractStringList(record: Record<string, unknown>, keys: readonly string[]): string[] {
  const found: string[] = [];
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === "string" && raw.trim()) {
      found.push(scrubPreviewText(raw, 200));
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim()) {
          found.push(scrubPreviewText(item, 200));
        }
      }
    }
  }
  return [...new Set(found)];
}

/**
 * What a command names, at most `limit`. `asRun`: in the reading of the system it runs on, as a
 * preview shows them; otherwise in every reading the rules judge, as how far it reaches is.
 */
function extractCommandTargets(rawCommand: string, asRun = true, limit = 12): string[] {
  const unwrappedLists = extractUnwrappedTokenLists(rawCommand, asRun);
  const targets: string[] = [];
  for (const tokenList of unwrappedLists) {
    let pastDoubleDash = false;
    for (const tok of tokenList.slice(1)) {
      const val = tok.value.trim();
      if (!val) continue;
      if (!pastDoubleDash && val === "--") {
        pastDoubleDash = true;
        continue;
      }
      if (!pastDoubleDash && val.startsWith("-")) continue;
      if (/^(?:&&|\|\||[|;]|[0-9]*>>?|[0-9]*<<?|&>>?|<>)$/.test(val)) continue;
      targets.push(scrubPreviewText(val, 200));
      if (targets.length >= limit) break;
    }
    if (targets.length >= limit) break;
  }
  if (targets.length > 0) return [...new Set(targets)];

  const scrubbed = scrubCredentialTokens(rawCommand);
  const tokens = scrubbed
    .split(/[\s;|&<>()]+/)
    .map((t) => t.replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
  if (tokens.length <= 1) return [];
  for (const tok of tokens.slice(1)) {
    if (tok.startsWith("-")) continue;
    if (/^(?:&&|\|\||[|;])$/.test(tok)) continue;
    targets.push(scrubPreviewText(tok, 200));
    if (targets.length >= limit) break;
  }
  return [...new Set(targets)];
}

function classifyShellBlastRadius(command: string, targets: readonly string[]): ActionBlastRadius {
  // Judged in every reading, as the risk is: on Windows a program of Git's reads `'` as a
  // quote where cmd.exe does not, so `env -S'rm -rf /'` names `/` to it.
  const variants = normalizeShellForPreview(command);
  const named = [...targets, ...extractCommandTargets(command, false, Number.POSITIVE_INFINITY)];
  if (
    variants.some((v) =>
      /\b(?:mkfs|dd|diskpart|format|shutdown|reboot|poweroff|killall|systemctl\s+(?:stop|disable|mask)|DROP\s+DATABASE|DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i.test(
        v,
      ),
    ) ||
    named.some((t) => /^\/(?:$|etc\b|usr\b|var\b|boot\b|bin\b|lib\b|sys\b|proc\b)/.test(t))
  ) {
    return "system_wide";
  }
  if (variants.some((v) => GIT_BLAST_RE.test(v))) {
    return "workspace";
  }
  if (
    variants.some(
      (v) =>
        /\s-[a-zA-Z]*[rR]/.test(v) ||
        /\brmdir\b|\b--recursive\b|\bfind\b[^\n;|&]*\s-delete\b/i.test(v),
    )
  ) {
    return "directory";
  }
  return targets.length > 1 ? "directory" : "single_item";
}

function isShellSnapshotDeterminableForPreview(
  rawCommand: string,
): boolean {
  return analyzeCommandSnapshotTargets(rawCommand).determinable;
}

/**
 * Builds a structured, secret-scrubbed `ActionPreview` describing reversibility,
 * targets, blast radius, and payload preview for permission prompts (F6.4).
 */
export function buildActionPreview(
  toolName: string,
  input: unknown,
  verdict: {
    sensitive?: boolean;
    reason?: string;
    commandRisk?: CommandRisk;
    summary?: RequestSummary;
    /** A program the command may run that it does not name (see `Verdict`). */
    unseenProgram?: string;
  } = {},
  context?: PolicyContext,
): ActionPreview {
  const rec = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (verdict.reason === "This was asked for from another device, not at this PC.") {
    return {
      irreversible: false,
      actionType: "other",
      targets: [],
      summary: "Blocked while away from PC",
      blastRadius: "single_item",
      previewPayload: {},
    };
  }
  const action = typeof rec["action"] === "string" ? rec["action"].trim() : "";
  const scrubbedSummaryDiff =
    typeof verdict.summary?.diff === "string" ? scrubCredentialTokens(verdict.summary.diff) : null;

  // 1. Shell commands (run_command, start_mission, or remote action="run")
  if (
    toolName === "run_command" ||
    toolName === "start_mission" ||
    (toolName === "remote" && action === "run")
  ) {
    const rawCommand =
      typeof rec["command"] === "string"
        ? rec["command"]
        : typeof verdict.summary?.rawCommand === "string"
          ? verdict.summary.rawCommand
          : typeof verdict.summary?.detail === "string"
            ? verdict.summary.detail
            : "";
    const scrubbedCommand = scrubCredentialTokens(rawCommand);
    const targets = extractCommandTargets(rawCommand);
    const isRemote = toolName === "remote";
    // A program the command does not name may change any file: no undo copy covers it.
    const { unseenProgram } = verdict;
    const snapshotDeterminable =
      !isRemote && !unseenProgram && isShellSnapshotDeterminableForPreview(rawCommand);
    const undoUnavailable = !isRemote && !snapshotDeterminable;
    const undoWarning = undoUnavailable
      ? unseenProgram
        ? `Undo is unavailable for this command because it may run ${unseenProgram}, which can change any file.`
        : "Undo is unavailable for this command because target paths cannot be determined ahead of time."
      : undefined;
    const destructive = normalizeShellForPreview(rawCommand).some((v) =>
      DESTRUCTIVE_SHELL_RE.test(v),
    );
    if (destructive) {
      const blastRadius = classifyShellBlastRadius(rawCommand, targets);
      return {
        irreversible: true,
        actionType: "shell_destructive",
        targets: targets.length > 0 ? targets : [scrubPreviewText(scrubbedCommand, 160)],
        summary: `Irreversible shell command (${blastRadius.replace("_", " ")}): ${scrubPreviewText(scrubbedCommand, 180)}${undoUnavailable ? " [Undo unavailable]" : ""}`,
        blastRadius,
        previewPayload: {
          command: scrubPreviewText(scrubbedCommand, 800),
          snapshotBacked: false,
          ...(undoUnavailable ? { undoUnavailable: true, undoWarning } : {}),
          ...(verdict.commandRisk ? { commandRisk: verdict.commandRisk } : {}),
          ...(isRemote && typeof rec["machine"] === "string"
            ? { machine: scrubPreviewText(rec["machine"], 80) }
            : {}),
        },
      };
    }
    return {
      irreversible: false,
      actionType: isRemote ? "remote_action" : "other",
      targets: targets.length > 0 ? targets : [scrubPreviewText(scrubbedCommand, 160)],
      summary: `Shell command: ${scrubPreviewText(scrubbedCommand, 180)}${undoUnavailable ? " [Undo unavailable: target paths cannot be determined ahead of time]" : ""}`,
      blastRadius: isRemote ? "external_recipients" : "single_item",
      previewPayload: {
        command: scrubPreviewText(scrubbedCommand, 800),
        snapshotBacked: snapshotDeterminable,
        ...(undoUnavailable ? { undoUnavailable: true, undoWarning } : {}),
        ...(verdict.commandRisk ? { commandRisk: verdict.commandRisk } : {}),
      },
    };
  }

  // 1b. Coding Companion host test execution (`plugin:code.run_tests`)
  if (isCodeRunTestsToolName(toolName)) {
    const extracted = extractCodeRunTestsArgs(input);
    const ws = context?.workspace ?? process.cwd();
    const preview = extracted.conflictError
      ? {
          ok: false,
          workspace: ws,
          command: "(refused: ambiguous arguments)",
          error: extracted.conflictError,
          hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
        }
      : previewTestCommand(ws, {
          ...(extracted.command !== undefined ? { command: extracted.command } : {}),
          ...(extracted.target !== undefined ? { target: extracted.target } : {}),
          ...(extracted.filter !== undefined ? { filter: extracted.filter } : {}),
        });
    const scrubbedCmd = scrubPreviewText(scrubCredentialTokens(preview.command), 400);
    const previewTargets = [
      preview.workspace,
      ...(extracted.target ? [scrubPreviewText(extracted.target, 200)] : []),
    ];
    return {
      irreversible: false,
      actionType: "other",
      targets: previewTargets,
      summary: `Run host tests (${scrubbedCmd}) in ${preview.workspace} — ${preview.hostExecutionNotice}${preview.error ? ` [Refused: ${preview.error}]` : ""}`,
      blastRadius: "workspace",
      previewPayload: {
        command: scrubbedCmd,
        ...(preview.runner ? { runner: preview.runner } : {}),
        ...(preview.program ? { program: preview.program } : {}),
        ...(preview.args ? { args: preview.args } : {}),
        ...(preview.argv ? { argv: preview.argv } : {}),
        workspace: preview.workspace,
        hostExecution: true,
        outsidePluginSandbox: true,
        warning: preview.hostExecutionNotice,
        ...(preview.error ? { error: preview.error } : {}),
      },
    };
  }

  // 2. Local file writes
  if (toolName === "write_file" || (toolName === "remote" && (action === "write_file" || action === "put"))) {
    const path = typeof rec["path"] === "string" ? scrubPreviewText(rec["path"], 240) : "";
    const content = typeof rec["content"] === "string" ? rec["content"] : "";
    const isRemote = toolName === "remote";
    const insideWorkspace = Boolean(path && context?.workspace && isInside(path, context.workspace));
    const blastRadius: ActionBlastRadius = isRemote
      ? "external_recipients"
      : insideWorkspace
        ? "workspace"
        : "single_item";
    return {
      irreversible: isRemote,
      actionType: isRemote ? "remote_action" : "file_write",
      targets: path ? [path] : [],
      summary: `${isRemote ? "Remote file write" : "Write file"}${path ? `: ${path}` : ""} (${content.length} chars)`,
      blastRadius,
      previewPayload: {
        ...(path ? { path } : {}),
        bytes: Buffer.byteLength(content, "utf8"),
        diff: scrubbedSummaryDiff,
        snapshotBacked: !isRemote,
      },
    };
  }

  const combinedName = action ? `${toolName}:${action}` : toolName;
  const matchName = normalizeToolNameForMatching(combinedName);

  // 3. Payments / financial transfers
  if (PAYMENT_TOOL_RE.test(matchName)) {
    const targets = extractStringList(rec, [
      "recipient",
      "to",
      "account",
      "destination",
      "vendor",
      "invoice",
      "invoiceId",
      "customer",
    ]);
    const amount = rec["amount"] ?? rec["total"] ?? rec["price"];
    const currency = typeof rec["currency"] === "string" ? rec["currency"].trim() : undefined;
    const amountLabel =
      amount !== undefined ? `${String(amount)}${currency ? ` ${currency}` : ""}` : "payment";
    return {
      irreversible: true,
      actionType: "payment",
      targets,
      summary: `Irreversible payment (${amountLabel})${targets.length ? ` to ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue({
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        recipients: targets,
        ...(action ? { action } : {}),
      }) as Record<string, unknown>,
    };
  }

  // 4. Public posts / publications / deployments
  if (PUBLIC_POST_TOOL_RE.test(matchName)) {
    const targets = extractStringList(rec, [
      "repo",
      "repository",
      "channel",
      "forum",
      "board",
      "url",
      "target",
      "environment",
      "org",
    ]);
    const title = typeof rec["title"] === "string" ? scrubPreviewText(rec["title"], 160) : undefined;
    const body =
      typeof rec["body"] === "string"
        ? rec["body"]
        : typeof rec["text"] === "string"
          ? rec["text"]
          : typeof rec["content"] === "string"
            ? rec["content"]
            : "";
    return {
      irreversible: true,
      actionType: "public_post",
      targets,
      summary: `Irreversible public post via ${toolName}${targets.length ? ` -> ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue({
        ...(title ? { title } : {}),
        ...(body ? { bodyPreview: body.slice(0, 300) } : {}),
        targets,
      }) as Record<string, unknown>,
    };
  }

  // 5. Outbound sends (email, SMS, chat, webhook, phone send/ping)
  if (
    OUTBOUND_SEND_TOOL_RE.test(matchName) ||
    (toolName === "phone" && (action === "send_text" || action === "send_link" || action === "send_file"))
  ) {
    const targets = extractStringList(rec, [
      "to",
      "cc",
      "bcc",
      "recipient",
      "recipients",
      "email",
      "channel",
      "chat_id",
      "phone",
      "number",
      "url",
      "webhook",
      "path",
    ]);
    const subject =
      typeof rec["subject"] === "string" ? scrubPreviewText(rec["subject"], 160) : undefined;
    const body =
      typeof rec["body"] === "string"
        ? rec["body"]
        : typeof rec["text"] === "string"
          ? rec["text"]
          : typeof rec["message"] === "string"
            ? rec["message"]
            : "";
    return {
      irreversible: true,
      actionType: "outbound_send",
      targets,
      summary: `Irreversible outbound send via ${toolName}${targets.length ? ` to ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue({
        ...(subject ? { subject } : {}),
        recipientCount: targets.length,
        targets,
        ...(body ? { bodyPreview: body.slice(0, 300) } : {}),
      }) as Record<string, unknown>,
    };
  }

  // 6. Deletes (tidy_storage, forget, delete_*, remove_*, etc.)
  if (
    toolName === "tidy_storage" ||
    toolName === "forget" ||
    DELETE_TOOL_RE.test(matchName)
  ) {
    const targets = extractStringList(rec, ["path", "id", "target", "file", "table", "bucket", "resource"]);
    const blastRadius: ActionBlastRadius =
      toolName === "tidy_storage"
        ? "workspace"
        : targets.some((t) => t.endsWith("/") || t.includes("*"))
          ? "directory"
          : "single_item";
    return {
      irreversible: true,
      actionType: "delete",
      targets:
        targets.length > 0
          ? targets
          : toolName === "tidy_storage"
            ? ["unused downloaded models / voice designer"]
            : [],
      summary: `Irreversible delete via ${toolName}${targets.length ? `: ${targets.join(", ")}` : ""}`,
      blastRadius,
      previewPayload: scrubPreviewValue({
        targets,
        ...(action ? { action } : {}),
        snapshotBacked: false,
      }) as Record<string, unknown>,
    };
  }

  // 7. Fallback for MCP / remote / windows / other tools
  const targets = extractStringList(rec, ["path", "url", "target", "machine", "window", "id"]);
  if (toolName.startsWith("mcp:")) {
    return {
      irreversible: false,
      actionType: "mcp_action",
      targets,
      summary: `MCP tool ${toolName}${targets.length ? ` (${targets.join(", ")})` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
    };
  }
  if (toolName === "remote") {
    return {
      irreversible: false,
      actionType: "remote_action",
      targets,
      summary: `Remote action (${action || "call"})${targets.length ? `: ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
    };
  }
  return {
    irreversible: false,
    actionType: "other",
    targets,
    summary: scrubPreviewText(verdict.summary?.title || verdict.reason || toolName, 180),
    blastRadius: "single_item",
    previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
  };
}
