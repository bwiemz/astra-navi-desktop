import { isNetworkPath } from "../pathIdentity.ts";

/**
 * Shared leaf constants, reason strings, shell token/wrapper specifications, and pure
 * helper primitives used across `src/core/riskRules/*`. Zero upward imports.
 */

export const SENSITIVE_REASON =
  "This touches a place where passwords, keys or sign-in data are kept.";
export const HIDDEN_HOME_REASON =
  "This file is inside a hidden dotfile or dotdirectory under your home folder, which often holds app credentials, tokens, or private configuration.";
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

/**
 * A Windows network or device path by its spelling (`\\host\share`, `//host/share`,
 * `\\?\...`, `\??\...`, the drive the home share is mapped to; see `isNetworkPath`). Looking
 * one up on disk would reach out to that machine (and offer it the account's sign-in), so it
 * is never looked up while a command is judged; `leadsToAnotherMachineSync` also follows
 * links to one. On other systems `//` is a local folder.
 */
export function isWindowsNetworkPath(path: string): boolean {
  return isNetworkPath(path);
}

/** Bash's `$'...'` quoting, as the shell reads it (`$'as\x74ra'` is `astra`). */
export function decodeAnsiCQuoting(command: string): string {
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

/** Why a line that runs a program through one of `CMD_LAUNCHERS` is asked about. */
export function cmdLauncherReason(launcher: string): string {
  return `On Windows, cmd.exe's "${launcher}" runs a program named further on in the line, and which file that is (one in the command's own folder, say) is not worked out here. Allow it only if you know what it runs.`;
}

/** Added to the question about a line cmd.exe runs as more than one command. */
export const CMD_SEVERAL_COMMANDS_NOTE =
  "On Windows, cmd.exe runs this line as more than one command: a line break, or an & or | outside double quotes, ends a command there, and ' quotes nothing. So a yes is for this once and is not remembered for the chat.";

/** Why a command is asked about when a program of its name is in the folder it runs in. */
export function plantedProgramReason(found: string): string {
  return `On Windows a program is looked for in the command's own folder before the system's, so ${found} there would run in place of the one on the search path. Allow it only if you put it there.`;
}

export const ANOTHER_MACHINE_REASON =
  "This names a place on another computer: a network path, or a link, a mapped drive or a folder that leads to one. Windows offers that computer your sign-in as soon as anything there is opened or even looked at, so nothing there was looked at to judge this, and it is asked about every time.";

export const DANGEROUS_REASON =
  "This command runs remote code, wipes critical files, opens a reverse shell, or terminates processes broadly.";

export const WEB_REASON =
  "This address points at this computer or network, or is long enough to be carrying information out.";

export interface ShellToken {
  value: string;
  wasQuoted: boolean;
}

export type WrapperPositionalDecision = "consume" | "consume_and_done" | "skip_cmd" | "done";

export interface WrapperSpec {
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

export const GNU_TIMEOUT_DURATION_RE =
  /^(?:[+-]?inf(?:inity)?[smhd]?|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|[+-]?0x(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)(?:p[+-]?\d+)?[smhd]?)$/i;

export const WRAPPER_SPECS: ReadonlyMap<string, WrapperSpec> = new Map<string, WrapperSpec>([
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

export const SHELL_INTERPRETER_CMDS = new Set([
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

export const SQL_CLIENT_CMDS = new Set([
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

export const NON_EXEC_DATA_CMDS = new Set([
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

export const FALLBACK_DESTRUCTIVE_VERBS = new Set([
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

export const FALLBACK_EGRESS_VERBS = new Set([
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

export const FALLBACK_DATA_VALUE_FLAGS = new Set([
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

export const SHELL_ZERO_ARG_LONG_FLAGS = new Set([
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

export type LongFlagResolution = {
  type: "split" | "script" | "required" | "none";
  matchedFull: string;
};

export function resolveLongFlagKind(spec: WrapperSpec, longFlag: string): LongFlagResolution | null {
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
