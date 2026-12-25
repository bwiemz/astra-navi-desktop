import { parseWrapperInvocation } from "./riskRules/shellUnwrap.ts";
import { SHELL_INTERPRETER_CMDS, WRAPPER_SPECS } from "./riskRules/shared.ts";

/**
 * What the words of one simple command say: which program or script really runs, whether it is a
 * test or a build, and which files and folders it makes anew. For `commandSteps.ts`.
 */

/** Start the program after them and leave what it does as it is. */
const STARTERS: ReadonlySet<string> = new Set([
  "builtin", "command", "doas", "eatmydata", "env", "exec", "ionice", "nice", "nohup", "setsid",
  "stdbuf", "sudo", "time", "timeout",
]); // prettier-ignore
/** Start the program named after their own options. */
const LAUNCHERS: ReadonlySet<string> = new Set([
  "bunx", "call", "cross-env", "dotenv", "npx", "pnpx", "uvx", "winpty", "wsl", "xvfb-run",
]); // prettier-ignore
/** What "start" of cmd.exe takes in front of the program: a title, and options of its own. */
const NOT_STARTED = /^$|\s|^\/\w+$/;
/** What an "if" of cmd.exe asks before the command it is in front of. */
const CONDITION = /^(?:defined|exist)$/i;
/** Start the program named after one of their own words. */
const LAUNCHES_AFTER: Readonly<Record<string, RegExp>> = {
  bun: /^x$/, bundle: /^exec$/, deno: /^(?:run|task)$/, docker: /^(?:exec|run)$/, hatch: /^run$/,
  "docker-compose": /^(?:exec|run)$/, npm: /^(?:exec|x)$/, pdm: /^run$/, pipenv: /^run$/,
  pnpm: /^(?:dlx|exec)$/, poetry: /^run$/, rye: /^run$/, uv: /^run$/, yarn: /^(?:dlx|exec)$/,
}; // prettier-ignore
const INTERPRETERS: ReadonlySet<string> = new Set([
  "bun", "lua", "node", "perl", "php", "python", "ruby", "ts-node", "tsx",
]); // prettier-ignore

/** Names for programs that are the same one. */
const SAME_PROGRAM: readonly (readonly [RegExp, string])[] = [
  [/^(?:py|python[\d.]+)$/, "python"],
  [/^pip[\d.]+$/, "pip"],
  [/^nodejs$/, "node"],
  [/^podman$/, "docker"],
];

/** Options that take the word after them, of the programs that are looked into here. */
const TAKES_A_VALUE =
  /^(?:-[CFHPRefjnpuvwxIWXr]|-pl|--(?:build|config|context|cwd|dir|directory|entrypoint|env|env-file|exclude-task|file|filter|host|import|jobs|kubeconfig|loader|mount|name|namespace|network|package|prefix|profile|project|projects|repo|require|tests|user|volume|workdir|workspace))$/;

/** Hand an interpreter code to run in place of a script. */
const CODE_OPTION = /^(?:-[a-zA-Z]*[ceEp]|--(?:command|eval|print))$/;
const SCRIPT_ENDING = /\.(?:[cm]?[jt]sx?|bash|bat|cmd|lua|php|pl|ps1|py|rb|sh|zsh)$/i;
/** Where the programs of the system are, which are the same ones by their name alone. */
const SYSTEM_FOLDER = /^\/(?:usr\/)?(?:local\/)?s?bin\/[^/]+$/;
export const SETTING = /^[A-Za-z_]\w*=/;

export function isOption(word: string): boolean {
  return word.startsWith("-") && word !== "-";
}

export function baseName(word: string): string {
  return word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
}

/** The program a word names, without its folder and its Windows ending. */
export function programName(word: string): string {
  const name = baseName(word)
    .toLowerCase()
    .replace(/\.(?:bat|cmd|exe)$/, "");
  return SAME_PROGRAM.find(([pattern]) => pattern.test(name))?.[1] ?? name;
}

/** True for a file of the project's own, by its path or its ending. */
export function isScript(word: string): boolean {
  return (/[\\/]/.test(word) && !SYSTEM_FOLDER.test(word)) || SCRIPT_ENDING.test(word);
}

/** The words a name is made of: "check-types", "test:unit", "deployToProd2". */
export function wordsIn(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z\d])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** What a script or a target is called, in words. */
export function wordsOfName(word: string): string[] {
  return wordsIn(baseName(word).replace(SCRIPT_ENDING, ""));
}

/** The words that are neither an option nor the value of one. */
export function operands(args: readonly string[]): string[] {
  return args.filter(
    (word, at) =>
      !isOption(word) &&
      // The last word is what it is about: "pnpm -w test".
      !(at > 0 && at < args.length - 1 && TAKES_A_VALUE.test(args[at - 1] ?? "")),
  );
}

/** The words from the first that is neither an option nor a setting ("CI=1") on. */
function fromFirstOperand(args: readonly string[]): readonly string[] {
  let at = 0;
  while (isOption(args[at] ?? "") || SETTING.test(args[at] ?? "")) {
    at += TAKES_A_VALUE.test(args[at] ?? "") && at + 2 < args.length ? 2 : 1;
  }
  return args.slice(at);
}

/** True for "exist dist rmdir dist", which is what is behind an "if" of cmd.exe. */
export function isConditional([first = "", second = ""]: readonly string[]): boolean {
  return CONDITION.test(/^not$/i.test(first) ? second : first);
}

/** A command without what is written in front of it only to start it. */
export function bareCommand(words: readonly string[]): {
  /** "NAME=value" settings it is started with. */
  readonly settings: readonly string[];
  readonly words: readonly string[];
} {
  const settings: string[] = [];
  const asks = /^not$/i.test(words[0] ?? "") ? 1 : 0;
  let bare = isConditional(words) ? words.slice(asks + 2) : words;
  for (;;) {
    const program = programName(bare[0] ?? "");
    const spec = STARTERS.has(program) ? WRAPPER_SPECS.get(program) : undefined;
    // "command -v node" starts nothing: it says where the program is.
    if (!spec || (program === "command" && /^-[vV]/.test(bare[1] ?? ""))) break;
    const parsed = parseWrapperInvocation(
      spec,
      bare.map((value) => ({ value, wasQuoted: false })),
    );
    if (parsed.kind !== "tokens" || parsed.stoppedEarly || parsed.remaining.length === 0) break;
    const own = bare.slice(1, bare.length - parsed.remaining.length);
    if (program === "env") settings.push(...own.filter((word) => SETTING.test(word)));
    // As someone else it is not quite the same.
    if (program === "sudo") settings.push(`sudo=${own.join(" ")}`);
    bare = parsed.remaining.map((token) => token.value);
  }
  return { settings, words: bare };
}

/** The script or the program that does the work: "npx turbo run build" and "node x.js" start it. */
export function startedBy(words: readonly string[]): readonly string[] {
  let started = words;
  for (let depth = 0; depth < 4; depth += 1) {
    const inner = startedFirst(started);
    if (inner === null || inner.length === 0) break;
    started = inner;
  }
  return started;
}

function startedFirst([first = "", ...args]: readonly string[]): readonly string[] | null {
  const program = programName(first);
  if (/^start$/i.test(first)) return args.slice(args.findIndex((arg) => !NOT_STARTED.test(arg)));
  if (LAUNCHERS.has(program)) return fromFirstOperand(args);
  if (
    SHELL_INTERPRETER_CMDS.has(program) ||
    program === "powershell" ||
    /^(?:\.|source)$/.test(first)
  ) {
    if (args.some((arg) => /^-\w*c$/i.test(arg))) return null;
    // By its path: "bash test" runs a file of that name, not the shell's own `test`.
    const told = args.findIndex((arg) => /^-file$/i.test(arg));
    const [script, ...rest] = args.slice(
      told < 0 ? args.findIndex((arg) => !isOption(arg)) : told + 1,
    );
    if (script === undefined || isOption(script)) return null;
    return [/[\\/]/.test(script) ? script : `./${script}`, ...rest];
  }
  const after = Object.hasOwn(LAUNCHES_AFTER, program) ? LAUNCHES_AFTER[program] : undefined;
  if (after) {
    const own = operands(args).slice(0, 2);
    const verb = own.find((word) => after.test(word));
    if (verb === undefined || (verb !== own[0] && own[0] !== "compose")) return null;
    const rest = fromFirstOperand(args.slice(args.indexOf(verb) + 1));
    // The first word is the image or the container.
    return program.startsWith("docker") ? rest.slice(1) : rest;
  }
  if (!INTERPRETERS.has(program)) return null;
  if (program === "python") {
    const module = args.indexOf("-m");
    if (module >= 0 && args.slice(0, module).every(isOption)) return args.slice(module + 1);
  }
  const rest = fromFirstOperand(args);
  const own = args.slice(0, args.length - rest.length);
  if (program === "node" && own.includes("--test")) return ["test", ...rest];
  return own.some((option) => CODE_OPTION.test(option)) ? null : rest;
}

/** Test, check, compile or tidy up code. The words they are given say on what, and not what for. */
const CHECKING_PROGRAMS =
  /^(?:actionlint|autopep8|ava|black|c\+\+|c8|cc|clang(?:\+\+|-format|-tidy)?|cppcheck|ctest|cypress|eslint|flake8|g\+\+|gcc|gofmt|goimports|golangci-lint|isort|javac|jest|karma|ktlint|mocha|mypy|nox|nyc|oxlint|phpstan|phpunit|playwright|prettier|psalm|py\.test|pylint|pyright|pytest|rspec|rubocop|ruff|rustc|rustfmt|shellcheck|shfmt|staticcheck|stylelint|swiftlint|tap|tox|tsc|unittest|vitest|yamllint)$/;
/** "2e" is what is left of "e2e". */
const TEST_WORD =
  /^(?:2e|bench\w*|checks?|coverage|format|lint|smoke|specs?|tests?|testing|typecheck|verify|validate)$/;
const BUILD_WORD =
  /^(?:assemble|builds?|builder|bundle|compile|dist|esbuild|msbuild|rollup|tsc|tsup|webpack|xcodebuild)$/;
/** Build when given no target. */
const BUILDS_BY_DEFAULT = /^(?:g?make|ninja)$/;
const TEST_FILE =
  /^test_.+\.(?:py|rb)$|_(?:spec|test)\.(?:exs|py|rb)$|\.(?:spec|test)\.[cm]?[jt]sx?$/i;

/** True for a file that tests what the rest of its name says: "test_pay.py" pays nothing. */
export function isTestFile(word: string): boolean {
  return TEST_FILE.test(baseName(word));
}

/** A test, a check or a build, by the words it is called by; null for anything else. */
export function remakes(words: readonly string[]): "test" | "build" | null {
  const [first = "", ...args] = startedBy(words);
  const program = programName(first);
  if (program === "tsc") return args.includes("--noEmit") ? "test" : "build";
  if (CHECKING_PROGRAMS.test(program) || isTestFile(first)) return "test";
  const own = operands(args);
  if (BUILDS_BY_DEFAULT.test(program) && own.every((word) => word.includes("="))) return "build";
  // It makes a folder, and sends nothing.
  if (program === "dotnet" && own[0] === "publish") return "build";
  // A script is known by its name, and a runner by the target it is given.
  const said = [
    ...wordsOfName(first),
    ...own
      .slice(0, 3)
      .filter((word) => !/[./\\]/.test(word))
      .flatMap(wordsIn),
  ];
  if (said.some((word) => BUILD_WORD.test(word))) return "build";
  return said.some((word) => TEST_WORD.test(word)) ? "test" : null;
}

/** What a command takes away or makes anew of what is there when it starts. */
export interface Clearing {
  /** Files and folders. One that ends in "*" stands for every folder in there that a build makes. */
  readonly paths: readonly string[];
  /** False for a build: it may make room first for what it makes. */
  readonly isCertain: boolean;
  /** So much is in there that only what is known to have been put there counts. */
  readonly isWide: boolean;
  /** Only files that are called so. */
  readonly called?: RegExp;
}
const CLEARS_NOTHING: Clearing = { paths: [], isCertain: false, isWide: false };
const EVERY_OUTPUT = "*";

/** They take away the files and folders they are told. */
export const REMOVES = /^(?:del|erase|rd|remove-item|ri|rm|rmdir)$/;
/** Told to work in another folder than the one it is started in: that one, or the word after it. */
const ELSEWHERE = /^(?:-C|--(?:cwd|dir|directory|prefix|project-dir))(?:=(.+))?$/;

function withoutSlash(folder: string): string {
  return folder.replace(/(?<=[^\\/])[\\/]+$/, "");
}

/** "*.tmp" as a pattern for names. */
function namePattern(glob: string): RegExp {
  const plain = glob.slice(0, 100).replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${plain.replace(/\*+/g, ".*").replace(/\?/g, ".")}$`, "i");
}

function gitClears(args: readonly string[]): readonly string[] {
  const [verb = "", ...rest] = operands(args);
  const named = args.includes("--") ? args.slice(args.indexOf("--") + 1) : rest;
  switch (verb) {
    case "checkout":
      // A branch looks like a file; one that is called like a file written since is that file.
      return args.some((arg) => /^-[bB]$/.test(arg)) ? [] : named;
    case "restore":
      return named;
    case "clean":
      return named.length > 0 ? named : ["."];
    case "reset":
      return args.includes("--hard") ? ["."] : [];
    case "stash":
      return /^(?:push|save)?$/.test(rest[0] ?? "") ? ["."] : [];
  }
  return [];
}

export function clearedBy(words: readonly string[]): Clearing {
  const [first = "", ...args] = startedBy(words);
  const program = programName(first);
  const own = operands(args);
  const certain = { isCertain: true, isWide: false };
  if (REMOVES.test(program)) {
    const end = args.indexOf("--");
    const paths = args.filter(
      (word, at) =>
        (end >= 0 && at > end) ||
        (!isOption(word) && (program === "rm" || !/^\/[fsq]$/i.test(word))),
    );
    // Of "dist/*" and "*" it is the folder.
    const folders = paths.map(
      (path) => withoutSlash(path).replace(/(?:^|(?<=.)[\\/])\*$/, "") || ".",
    );
    return { paths: folders, ...certain };
  }
  switch (program) {
    case "git":
      return { paths: gitClears(args), isCertain: true, isWide: true };
    case "mv":
      return { paths: own.slice(0, -1), ...certain };
    case "find": {
      if (!args.some((arg, at) => arg === "-delete" || (arg === "-exec" && args[at + 1] === "rm")))
        break;
      const called = args[args.findIndex((arg) => /^-i?name$/.test(arg)) + 1];
      const folder = isOption(args[0] ?? "-") ? "." : (args[0] ?? ".");
      const isNamed = args.some((arg) => /^-i?name$/.test(arg)) && called !== undefined;
      return {
        paths: [folder],
        isCertain: true,
        isWide: true,
        ...(isNamed ? { called: namePattern(called) } : {}),
      };
    }
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun":
      if (args.length === 0 || /^(?:add|ci|i|install)$/.test(own[0] ?? "")) {
        return { paths: ["node_modules"], isCertain: own[0] === "ci", isWide: true };
      }
      break;
    case "tar":
    case "unzip": {
      const into = args[args.findIndex((arg) => /^(?:-C|--directory|-d)$/.test(arg)) + 1];
      const isPut = args.some((arg) => /^(?:-C|--directory|-d)$/.test(arg)) && into !== undefined;
      return isPut
        ? { paths: [withoutSlash(into)], isCertain: false, isWide: false }
        : CLEARS_NOTHING;
    }
    case "chmod":
    case "docker":
    case "docker-compose":
    case "mkdir":
    case "touch":
      return CLEARS_NOTHING;
  }
  const said = [
    ...wordsOfName(first),
    ...own.filter((word) => !/[./\\]/.test(word)).flatMap(wordsIn),
  ];
  const isCertain = !CHECKING_PROGRAMS.test(program) && said.includes("clean");
  if (!isCertain && remakes(words) !== "build") return CLEARS_NOTHING;
  const elsewhere = args.flatMap((arg, at) => {
    const told = ELSEWHERE.exec(arg);
    const folder = told && (told[1] ?? args[at + 1]);
    return folder ? [`${withoutSlash(folder)}/${EVERY_OUTPUT}`] : [];
  });
  return { paths: elsewhere.length > 0 ? elsewhere : [EVERY_OUTPUT], isCertain, isWide: false };
}

/** The files a command writes, beside those its output is sent to; `isAnew`: over what they held. */
export function writtenBy(words: readonly string[]): {
  readonly files: readonly string[];
  readonly isAnew: boolean;
} {
  const [first = "", ...args] = words;
  const program = programName(first);
  const isOfWindows = /^(?:copy|move|robocopy|xcopy)$/.test(program);
  const own = operands(args).filter((word) => !isOfWindows || !/^\/[\w:]+$/.test(word));
  const target = own.at(-1);
  switch (program) {
    case "copy":
    case "cp":
    case "install":
    case "ln":
    case "move":
    case "mv":
    case "robocopy":
    case "xcopy": {
      if (target === undefined || own.length < 2) break;
      // It is put there, or in there when that is a folder.
      const within = own
        .slice(0, -1)
        .map((file) => `${withoutSlash(target)}/${baseName(withoutSlash(file))}`);
      return { files: [withoutSlash(target), ...within], isAnew: true };
    }
    case "perl":
    case "sed":
      return {
        files: args.some((arg) => /^(?:-[a-zA-Z]*i|--in-place)/.test(arg)) ? own : [],
        isAnew: false,
      };
    case "tee":
      return { files: own, isAnew: !args.some((arg) => /^(?:-a|--append)$/.test(arg)) };
  }
  // "pandoc a.md -o a.html"; what "-o" is for others is no name of a file.
  const files = args
    .flatMap((arg, at) => {
      const output = /^(?:-o|--out(?:put|file)?)(?:=(.+))?$/.exec(arg);
      return output ? [output[1] ?? args[at + 1] ?? ""] : [];
    })
    .filter((file) => /^[^=]+\.\w+$/.test(file));
  return { files, isAnew: files.length > 0 };
}
