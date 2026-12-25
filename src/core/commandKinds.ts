import {
  isSafeGitReadOnlyArgs,
  READONLY_SNAPSHOT_SAFE_BINS,
  validateReadOnlyBinArgs,
} from "./shellSnapshotTargets/wrapperAndReadOnly.ts";
import { parseWrapperInvocation } from "./riskRules/shellUnwrap.ts";
import { WRAPPER_SPECS } from "./riskRules/shared.ts";
import { isReadOnlyWords } from "./shell.ts";

/**
 * What making a command a second time would do:
 *
 * - "look": it changes nothing, so its answer is all there is to it.
 * - "again": a test, a check, a build, or getting ready for one (dependencies, folders, `git
 *   add`). A second run leaves things as one run would, so it is run again after every fix.
 * - "change": anything else, and everything not recognised here.
 *
 * This never decides whether a command may run without a question (`isReadOnlyCommandIn` and
 * the permission rules do): only whether a repeat needs one of its own. So the lists hold what
 * people use every day, and a program missing from them costs a question.
 */
export type CommandKind = "look" | "again" | "change";

/** Set something for the rest of the line only, or end it. */
const LINE_SETTINGS: ReadonlySet<string> = new Set([
  ":", "activate", "cd", "chdir", "exit", "export", "popd", "pushd", "return", "set", "setlocal",
  "shopt", "sleep", "ulimit", "umask", "unset", "wait",
]); // prettier-ignore

/** Look and do nothing else, whatever they are given; besides those in `isReadOnlyWords`. */
const LOOKING_PROGRAMS: ReadonlySet<string> = new Set([
  "[", "bat", "column", "comm", "dig", "file", "findstr", "hexdump", "host", "jobs", "jq", "ldd",
  "less", "lsof", "more", "netstat", "nm", "nslookup", "objdump", "od", "ping", "printenv", "seq",
  "ss", "strings", "systeminfo", "tasklist", "test", "top", "tree", "where", "xxd",
]); // prettier-ignore

/** PowerShell's commands for looking at something and for shaping what is shown. */
const LOOKING_CMDLET =
  /^(?:compare-object|convert(?:from|to)-(?:csv|json)|format-(?:custom|hex|list|table|wide)|get-(?:acl|childitem|command|computerinfo|content|date|disk|filehash|help|history|item|itemproperty|location|module|nettcpconnection|process|service|variable|volume|winevent)|group-object|measure-object|resolve-path|select-(?:object|string)|sort-object|test-(?:connection|json|netconnection|path)|where-object)$/;

/** Programs that do many things: the ones that only look, by the words after the options. */
const LOOKING_SUBCOMMANDS: Readonly<Record<string, RegExp>> = {
  cargo: /^(?:metadata|tree)\b/,
  docker:
    /^(?:(?:compose|container|context|image|network|system|volume) )?(?:config|df|diff|history|images|info|inspect|list|logs|ls|port|ps|stats|top|version)\b/,
  "docker-compose": /^(?:config|images|logs|port|ps|top|version)\b/,
  gh: /^(?:[a-z]+ )?(?:checks|diff|list|status|view|watch)\b/,
  go: /^(?:doc|list|version)\b/,
  helm: /^(?:get|history|lint|list|ls|show|status|template|version)\b/,
  ip: /^(?:a|addr|address|l|link|n|neigh|r|route)(?: (?:get|list|ls|show)\b.*)?$/,
  kubectl:
    /^(?:api-resources|cluster-info|config (?:current-context|get-contexts|view)|describe|diff|events|explain|get|logs|rollout (?:history|status)|top|version)\b/,
  npm: /^(?:audit$|explain|info|list|ls|outdated|prefix|root|view|why)\b/,
  pip: /^(?:check|freeze|list|show)\b/,
  systemctl: /^(?:cat|is-active|is-enabled|is-failed|list-[a-z]+(?:-[a-z]+)?|status)\b/,
  terraform: /^(?:output|plan|providers|show|state (?:list|show)|validate|version)\b/,
};

/** Test, check, compile or tidy up code, whatever they are given. */
const CHECKING_PROGRAMS: ReadonlySet<string> = new Set([
  "actionlint", "autopep8", "ava", "black", "c++", "c8", "cc", "clang", "clang++", "clang-format",
  "clang-tidy", "compileall", "cppcheck", "ctest", "eslint", "flake8", "g++", "gcc", "gofmt", "goimports",
  "golangci-lint", "isort", "javac", "jest", "karma", "kotlinc", "ktlint", "mocha", "mypy", "nyc",
  "oxlint", "pest", "phpstan", "phpunit", "prettier", "psalm", "py.test", "pylint", "pyright", "pytest",
  "rspec", "rubocop", "ruff", "rustc", "rustfmt", "shellcheck", "shfmt", "staticcheck", "stylelint",
  "swiftlint", "tap", "tsc", "unittest", "vitest", "yamllint",
]); // prettier-ignore

/** The same, but at times told to do more ("msbuild App.sln /t:Publish"). */
const BUILDING_PROGRAMS: ReadonlySet<string> = new Set([
  "esbuild", "msbuild", "rollup", "tsup", "webpack", "xcodebuild",
]); // prettier-ignore
/** The same, run what the project calls its sessions ("tox -e release"). */
const SESSION_RUNNERS: ReadonlySet<string> = new Set(["nox", "tox"]);

/** Programs that do many things: what may be repeated, by the words after the options. */
const REPEATABLE_SUBCOMMANDS: Readonly<Record<string, RegExp>> = {
  biome: /^(?:check|ci|format|lint)\b/,
  bundle: /^install\b/,
  cargo: /^(?:add|bench|build|check|clippy|doc|fetch|fmt|nextest|test)\b/,
  cypress: /^run\b/,
  dart: /^(?:analyze|compile|fix|format|pub get|test)\b/,
  deno: /^(?:check|fmt|lint|test)\b/,
  docker: /^(?:(?:buildx|compose|image) )?build\b/,
  "docker-compose": /^build\b/,
  elm: /^make\b/,
  dotnet: /^(?:build|format|restore|test)\b/,
  flutter: /^(?:analyze|build|pub get|test)\b/,
  git: /^(?:add|config|fetch|init)\b/,
  go: /^(?:build|fmt|generate|get|mod|test|vet)\b/,
  meson: /^(?:compile|setup|test)\b/,
  pip: /^install\b/,
  pod: /^install\b/,
  poetry: /^(?:check|install|lock|sync)\b/,
  uv: /^(?:lock|pip install|sync)\b/,
};

/** Run a script the project names: `npm test`, `yarn workspace app build`. */
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["bun", "composer", "npm", "pnpm", "yarn"]);
/** Run every target they are given. */
const TARGET_RUNNERS: ReadonlySet<string> = new Set([
  "ant", "gmake", "gradle", "gradlew", "grunt", "gulp", "inv", "invoke", "just", "mage", "make",
  "mvn", "mvnw", "ninja", "rake", "sbt", "task",
]); // prettier-ignore
/** Of those, the ones that build when given no target at all. */
const BUILDS_BY_DEFAULT: ReadonlySet<string> = new Set(["gmake", "make", "ninja"]);
/** Run the one task named first; the words after it say on what. */
const TASK_RUNNERS: ReadonlySet<string> = new Set([
  "artisan", "astro", "bazel", "bazelisk", "gatsby", "hatch", "lerna", "manage.py", "mix", "next",
  "ng", "nuxt", "nx", "parcel", "playwright", "rails", "react-scripts", "setup.py", "swift", "turbo",
  "vite", "vue-cli-service", "zig",
]); // prettier-ignore

/** Start the program after them and leave what it does as it is, whatever their own options. */
const TRANSPARENT: ReadonlySet<string> = new Set([
  "builtin", "command", "eatmydata", "env", "exec", "ionice", "nice", "nohup", "setsid", "stdbuf",
  "time", "timeout",
]); // prettier-ignore
/** The same, but as someone else or many times over: the kind stays, the deed does not. */
const REPEATERS: ReadonlySet<string> = new Set(["doas", "sudo", "watch", "xargs"]);
/** Start the program named after them. */
const LAUNCHERS: ReadonlySet<string> = new Set([
  "bunx", "call", "cross-env", "dotenv", "npx", "pnpx", "uvx", "winpty", "xvfb-run",
]); // prettier-ignore
/** Start the program named after one of their own words. */
const LAUNCHES_AFTER: Readonly<Record<string, RegExp>> = {
  bun: /^x$/, bundle: /^exec$/, deno: /^(?:run|task)$/, hatch: /^run$/, npm: /^(?:exec|x)$/, pdm: /^run$/,
  pipenv: /^run$/, pnpm: /^(?:dlx|exec)$/, poetry: /^run$/, rye: /^run$/, uv: /^run$/,
  yarn: /^(?:dlx|exec)$/,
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

/** Options that take the word after them, among those written in front of a sub-command. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-C", "-F", "-H", "-P", "-R", "-f", "-j", "-n", "-p", "-pl", "-w", "-x", "--config", "--context",
  "--cwd", "--dir", "--directory", "--env-file", "--exclude-task", "--file", "--filter", "--host",
  "--jobs", "--kubeconfig", "--namespace", "--package", "--prefix", "--profile", "--project",
  "--projects", "--repo", "--tests", "--workspace",
]); // prettier-ignore
/** The same for an interpreter, before its script. */
const INTERPRETER_OPTIONS: ReadonlySet<string> = new Set([
  "-I", "-W", "-X", "-r", "--import", "--loader", "--require",
]); // prettier-ignore
/** The same for `docker run` and `docker exec`, before the image or the container. */
const CONTAINER_OPTIONS: ReadonlySet<string> = new Set([
  "-e", "-p", "-u", "-v", "-w", "--entrypoint", "--env", "--env-file", "--mount", "--name",
  "--network", "--user", "--volume", "--workdir",
]); // prettier-ignore

/** What a script or target may say it does, for it to be a test or a check ... */
const TEST_WORD =
  /^(?:benchmarks?|checks?|ci|coverage|e2e|fmt|format|integration|lint|smoke|specs?|tests?|testing|tsc|typecheck|unit|unittests?|validate|verify)$/;
/** ... or a build. */
const BUILD_WORD = /^(?:assemble|builds?|bundle|compile)$/;
/** What it may not say beside that: "build:deploy" and "test:email" do more. */
const MORE_WORD =
  /^(?:delet|deploy|drop$|e?mail|install|migrat|notif|publish|purge|push|releas|remov|reset|restart|seed|send|serve$|start|upload)/;
/** Targets every makefile has, which only make or clear away what a build makes. */
const BUILD_TARGET = /^(?:all|clean|package)$/;
/** What a build or a package manager makes and can make again. */
const MADE_FOLDER =
  /^(?:\.cache|\.next|\.nuxt|\.pytest_cache|\.turbo|__pycache__|build|coverage|dist|node_modules|out|target)$/;

/** A file that tests what the rest of its name says: "test_upload.py" uploads nothing for good. */
const TEST_FILE = /^test_.+\.(?:py|rb)$|\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const TEST_FOLDER = /^(?:__tests__|e2e|specs?|tests?)$/i;
const SCRIPT_ENDING = /\.(?:[cm]?[jt]s|bash|bat|cmd|lua|php|pl|ps1|py|rb|sh|zsh)$/i;
const SYSTEM_FOLDER = /^\/(?:usr\/)?(?:local\/)?s?bin\/[^/]+$/;
/** Hand an interpreter code to run in place of a script. */
const CODE_OPTION = /^(?:-[a-zA-Z]*[ceEp]|--(?:command|eval|print))$/;
/** Files that only set up the shell reading them. */
const SHELL_SETUP = /^(?:activate(?:\.\w+)?|\.env(?:\.\w+)*|env|\.?\w*(?:profile|rc)|nvm\.sh)$/i;

const SETTING = /^[A-Za-z_]\w*=/;

function isOption(word: string): boolean {
  return word.startsWith("-") && word !== "-";
}

function baseName(word: string): string {
  return word.split(/[\\/]/).at(-1) ?? "";
}

/** One name for a program that goes by several; any other word as it is. */
export function commonName(word: string): string {
  return SAME_PROGRAM.find(([pattern]) => pattern.test(word))?.[1] ?? word;
}

/** The program a word names, without its folder and its Windows ending. */
export function programName(word: string): string {
  const name = baseName(word).toLowerCase();
  return commonName(name.replace(/\.(?:bat|cmd|exe)$/, ""));
}

/** Where to read on after the option at `at`: past its value too, when it takes one. */
function afterOption(
  words: readonly string[],
  at: number,
  valueOptions: ReadonlySet<string>,
): number {
  const option = words[at] ?? "";
  if (!valueOptions.has(option)) return at + 1;
  // A single letter means one thing to one program and another to the next ("pnpm -w test").
  // So it takes neither the last word nor one that says what the line does.
  const value = words[at + 1] ?? "";
  const surelyTakes = option.startsWith("--") || (at + 2 < words.length && !saysMore(value));
  return at + (surelyTakes ? 2 : 1);
}

/** The words that are neither an option nor the value of one. */
function operands(args: readonly string[]): string[] {
  const found: string[] = [];
  for (let at = 0; at < args.length;) {
    const word = args[at] ?? "";
    if (isOption(word)) {
      at = afterOption(args, at, VALUE_OPTIONS);
      continue;
    }
    found.push(word);
    at += 1;
  }
  return found;
}

/** The words from the first that is neither an option nor a setting ("CI=1") on. */
function fromFirstOperand(
  args: readonly string[],
  valueOptions: ReadonlySet<string> = VALUE_OPTIONS,
): readonly string[] {
  let at = 0;
  while (at < args.length) {
    const word = args[at] ?? "";
    if (isOption(word)) at = afterOption(args, at, valueOptions);
    else if (SETTING.test(word)) at += 1;
    else break;
  }
  return args.slice(at);
}

/** The words a name is made of: "check-types", "test:unit", "testDebugUnitTest". */
function wordsIn(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function saysMore(name: string): boolean {
  return wordsIn(name).some((word) => MORE_WORD.test(word));
}

/** The same for what a build is told beside its name, where "Release" is how it builds. */
function tellsMore(argument: string): boolean {
  return wordsIn(argument).some((word) => word !== "release" && MORE_WORD.test(word));
}

/** What a script or target says it does, or null when it says neither, or more than that. */
function saidTask(name: string): "test" | "build" | null {
  const words = wordsIn(name);
  if (words.some((word) => MORE_WORD.test(word))) return null;
  if (words.some((word) => TEST_WORD.test(word))) return "test";
  return words.some((word) => BUILD_WORD.test(word)) ? "build" : null;
}

/** A task with the words after it. A test runs on them; a build can be told to do more. */
function isRepeatableTask(name: string, rest: readonly string[]): boolean {
  const task = saidTask(name);
  return task === "test" || (task === "build" && !rest.some(tellsMore));
}

/** Curl's options for showing an answer: how it is asked for, waited for and printed. */
const CURL_LOOKS =
  /^(?:-[fgikLsSvI46]+|--(?:compressed|fail|head|include|insecure|location|show-error|silent|verbose))$/;
const CURL_LOOKS_WITH_VALUE =
  /^(?:-[HAmw]|--(?:connect-timeout|header|max-time|retry|user-agent|write-out))$/;

/** True for a plain GET that keeps nothing, at an address that does not say it sets something off. */
function curlOnlyLooks(args: readonly string[]): boolean {
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at] ?? "";
    const next = args[at + 1] ?? "";
    const discards = /^(?:-[sS]*o|--output)$/.test(word) && /^(?:-|\/dev\/null|nul)$/i.test(next);
    const gets = /^(?:-[sS]*X|--request)$/.test(word) && /^(?:GET|HEAD)$/.test(next);
    if (discards || gets || CURL_LOOKS_WITH_VALUE.test(word)) at += 1;
    else if (isOption(word) ? !CURL_LOOKS.test(word) : saysMore(word)) return false;
  }
  return true;
}

function onlyLooks(program: string, args: readonly string[]): boolean {
  if (LINE_SETTINGS.has(program) || LOOKING_PROGRAMS.has(program)) return true;
  if (LOOKING_CMDLET.test(program)) return true;
  if (READONLY_SNAPSHOT_SAFE_BINS.has(program)) return validateReadOnlyBinArgs(program, args);
  switch (program) {
    case "curl":
      return curlOnlyLooks(args);
    case "awk":
    case "gawk":
      return !args.some((arg) => /inplace|system\s*\(|\|\s*"|"\s*\||print[^;}\n]*>/.test(arg));
    case "sed":
      return !args.some(
        (arg) =>
          /^(?:-[A-Za-z]*i|--in-place)/.test(arg) || /(?:^|[;{}/\d$!])\s*[wW]\s+\S/.test(arg),
      );
    case "find":
      return !args.some((arg) => /^\\?-(?:delete|exec|execdir|fls|fprint\w*|ok|okdir)$/.test(arg));
    case "command":
      return /^-[vV]/.test(args[0] ?? "");
    case "git":
      return isSafeGitReadOnlyArgs(args) || /^stash (?:list|show)\b/.test(operands(args).join(" "));
    case "journalctl":
      return !args.some((arg) => /^--(?:flush|rotate|vacuum)/.test(arg));
    case ".":
    case "source":
      return SHELL_SETUP.test(baseName(args[0] ?? ""));
    case "pnpm":
    case "yarn":
      return onlyLooks("npm", args);
  }
  const looking = Object.hasOwn(LOOKING_SUBCOMMANDS, program) && LOOKING_SUBCOMMANDS[program];
  return looking ? looking.test(operands(args).join(" ")) : false;
}

/** A command without what is written in front of it only to start it. */
export interface BareCommand {
  /** "NAME=value" settings it is started with. */
  readonly settings: readonly string[];
  readonly words: readonly string[];
}

/** Takes off one program that only starts the rest, or null when there is none in front. */
function unwrapped(words: readonly string[], wrappers: ReadonlySet<string>): BareCommand | null {
  const program = programName(words[0] ?? "");
  const spec = wrappers.has(program) ? WRAPPER_SPECS.get(program) : undefined;
  // "command -v node" starts nothing: it says where the program is.
  if (!spec || (program === "command" && /^-[vV]/.test(words[1] ?? ""))) return null;
  const tokens = words.map((value) => ({ value, wasQuoted: false }));
  const parsed = parseWrapperInvocation(spec, tokens);
  if (parsed.kind !== "tokens" || parsed.stoppedEarly) return null;
  return {
    settings: words
      .slice(1, words.length - parsed.remaining.length)
      .filter((word) => program === "env" && SETTING.test(word)),
    words: parsed.remaining.map((token) => token.value),
  };
}

/** What a command does, without what only starts, times or limits it. */
export function bareCommand(words: readonly string[]): BareCommand {
  const settings: string[] = [];
  let bare = words;
  for (let next = unwrapped(bare, TRANSPARENT); next?.words.length;) {
    settings.push(...next.settings);
    bare = next.words;
    next = unwrapped(bare, TRANSPARENT);
  }
  return { settings, words: bare };
}

/** The command a launcher starts, or null when `program` is none. */
function launchedBy(program: string, args: readonly string[]): readonly string[] | null {
  if (LAUNCHERS.has(program)) return fromFirstOperand(args);
  if (program === "python") {
    const module = args.indexOf("-m");
    return module >= 0 && args.slice(0, module).every(isOption) ? args.slice(module + 1) : null;
  }
  const [first = "", second = ""] = operands(args);
  if (program === "docker" || program === "docker-compose") {
    // "docker compose run --rm web pytest" runs the last word, in "web".
    const verb = first === "compose" ? second : first;
    if (verb !== "run" && verb !== "exec") return null;
    return fromFirstOperand(args.slice(args.indexOf(verb) + 1), CONTAINER_OPTIONS).slice(1);
  }
  const after = Object.hasOwn(LAUNCHES_AFTER, program) ? LAUNCHES_AFTER[program] : undefined;
  return after?.test(first) ? fromFirstOperand(args.slice(args.indexOf(first) + 1)) : null;
}

function packageRunnerRepeats(program: string, args: readonly string[]): boolean {
  let words = operands(args);
  if (words[0] === "workspace") words = words.slice(2);
  const isNamed = words[0] === "run" || words[0] === "run-script";
  if (isNamed) words = words.slice(1);
  else if (args.length === 0 || /^(?:add|ci|i|install)$/.test(words[0] ?? "")) return true;
  const [script = "", ...rest] = words;
  if (/^(?:t|tst)$/.test(script)) return true;
  if (isRepeatableTask(script, args.slice(args.lastIndexOf(script) + 1))) return true;
  // All but npm also start a program the project has installed: "yarn jest".
  return (
    !isNamed && program !== "npm" && !PACKAGE_RUNNERS.has(script) && isRepeatable(script, rest)
  );
}

function targetsRepeat(program: string, args: readonly string[]): boolean {
  const targets = operands(args).filter((word) => !word.includes("=") && !/^\d+$/.test(word));
  if (targets.length === 0) return BUILDS_BY_DEFAULT.has(program) && !args.some(saysMore);
  // Maven's "install" puts what it built in this account's own store, where a build looks.
  const isMaven = program === "mvn" || program === "mvnw";
  return targets.every(
    (target) =>
      BUILD_TARGET.test(target) || saidTask(target) !== null || (isMaven && target === "install"),
  );
}

function isRepeatable(program: string, args: readonly string[]): boolean {
  if (CHECKING_PROGRAMS.has(program)) return true;
  if (BUILDING_PROGRAMS.has(program)) return !args.some(tellsMore);
  if (SESSION_RUNNERS.has(program)) return !args.some(saysMore);
  if (TARGET_RUNNERS.has(program)) return targetsRepeat(program, args);
  if (TASK_RUNNERS.has(program)) {
    const task = operands(args).find((word) => !/^run(?:-many)?$/.test(word)) ?? "";
    return isRepeatableTask(task, args.slice(args.indexOf(task) + 1));
  }
  if (PACKAGE_RUNNERS.has(program) && packageRunnerRepeats(program, args)) return true;
  switch (program) {
    case "cmake":
      return !args.some((arg) => /^(?:-P|--install|install)$/.test(arg));
    case "node":
      return args.some((arg) => arg === "--check" || arg === "--test");
    case "chmod":
    case "md":
    case "mkdir":
    case "touch":
      return true;
    case "rd":
    case "rm":
    case "rmdir": {
      const folders = args.filter((word) => !isOption(word) && !/^\/[sq]$/i.test(word));
      return (
        folders.length > 0 &&
        folders.every((folder) => MADE_FOLDER.test(baseName(folder.replace(/(?<![\\/])[\\/]+$/, ""))))
      );
    }
  }
  const table = Object.hasOwn(REPEATABLE_SUBCOMMANDS, program) && REPEATABLE_SUBCOMMANDS[program];
  return table ? table.test(operands(args).join(" ")) && !args.includes("--push") : false;
}

/** A script of the project's own, judged by what it is called: "tests/run.js", "build.sh". */
function isRepeatableScript(path: string, args: readonly string[]): boolean {
  const file = baseName(path);
  const name = file.replace(SCRIPT_ENDING, "");
  if (isRepeatable(programName(name), args) || TEST_FILE.test(file)) return true;
  // Only below the folder the line runs in: a project may itself be kept in one called "test".
  const isAbsolute = /^(?:[\\/~]|[A-Za-z]:)/.test(path);
  const inTests =
    !isAbsolute &&
    path
      .split(/[\\/]/)
      .slice(0, -1)
      .some((part) => TEST_FOLDER.test(part));
  return (inTests && !saysMore(file)) || isRepeatableTask(name, args);
}

/** The kind of one simple command, given as its words without settings (see `CommandKind`). */
export function commandKind(words: readonly string[]): CommandKind {
  const inner = unwrapped(words, TRANSPARENT) ?? unwrapped(words, REPEATERS);
  if (inner !== null) return commandKind(inner.words);
  const [first, ...args] = words;
  // Settings alone, or `env` with nothing to start.
  if (first === undefined) return "look";
  const program = programName(first);
  const byPath = /[\\/]/.test(first) && !SYSTEM_FOLDER.test(first);
  if (!byPath && (isReadOnlyWords([first, ...args]) || onlyLooks(program, args))) return "look";
  if (byPath && program === "activate") return "look";
  const launched = launchedBy(program, args);
  if (launched !== null) {
    const [name, ...rest] = launched;
    if (name === undefined) return "change";
    // It may be a script of the project's: "pdm run test" is not the shell's own `test`.
    return isRepeatableTask(name, rest) ? "again" : commandKind(launched);
  }
  if (isRepeatable(program, args)) return "again";
  if (INTERPRETERS.has(program)) {
    const [script, ...rest] = fromFirstOperand(args, INTERPRETER_OPTIONS);
    const options = args.slice(0, args.length - rest.length);
    if (options.some((option) => CODE_OPTION.test(option))) return "change";
    if (script !== undefined) return isRepeatableScript(script, rest) ? "again" : "change";
  }
  const isScript = byPath || SCRIPT_ENDING.test(first);
  return isScript && isRepeatableScript(first, args) ? "again" : "change";
}
