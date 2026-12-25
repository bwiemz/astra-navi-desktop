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
 * - "unsure": it reads like one of those two and may do more: a script called "build:ship", a
 *   web address that need only be opened to switch something. Only the user can tell.
 * - "change": anything else, and everything not recognised here.
 *
 * This never decides whether a command may run without a question (`isReadOnlyCommandIn` and
 * the permission rules do): only whether a repeat needs one of its own. So the lists hold what
 * people use every day, and a program or a word missing from them costs a question.
 */
export type CommandKind = "look" | "again" | "unsure" | "change";

const WEIGHT: Readonly<Record<CommandKind, number>> = { look: 0, again: 1, unsure: 2, change: 3 };

/** What several things done together count as; a "look" when there are none. */
function heaviest(kinds: readonly CommandKind[]): CommandKind {
  return kinds.reduce((most, kind) => (WEIGHT[kind] > WEIGHT[most] ? kind : most), "look");
}

/** Of several ways to read one command, the one that knows it best. */
function lightest(kinds: readonly CommandKind[]): CommandKind {
  return kinds.reduce((least, kind) => (WEIGHT[kind] < WEIGHT[least] ? kind : least), "change");
}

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
/** The word or option with which a program that looks does more than that. */
const CHANGES_WITH: Readonly<Record<string, RegExp>> = {
  date: /^(?:\d|-s|--set)/,
  hostname: /^(?:[^-]|-[bF]|--(?:boot|file))/,
  ss: /^(?:-[a-zA-Z]*K|--kill$)/,
  tree: /^-o/,
  xxd: /^-(?:r|revert)/,
};

/** PowerShell's commands for looking at something and for shaping what is shown. */
const LOOKING_CMDLET =
  /^(?:compare-object|convert(?:from|to)-(?:csv|json)|format-(?:custom|hex|list|table|wide)|get-(?:acl|childitem|command|computerinfo|content|date|disk|filehash|help|history|item|itemproperty|location|module|nettcpconnection|process|service|variable|volume|winevent)|group-object|measure-object|resolve-path|select-(?:object|string)|sort-object|test-(?:connection|json|netconnection|path)|where-object)$/;

/** Programs that do many things: the ones that only look, by the words after the options. */
const LOOKING_SUBCOMMANDS: Readonly<Record<string, RegExp>> = {
  cargo: /^(?:metadata|tree)\b/,
  docker:
    /^(?:compose (?:config|images|logs|ls|port|ps|stats|top|version)|(?:(?:config|container|context|image|network|system|volume) )?(?:df|diff|history|images|info|inspect|list|logs|ls|port|ps|stats|top|version))\b/,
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
  "electron-builder", "esbuild", "msbuild", "rollup", "tsup", "webpack", "xcodebuild",
]); // prettier-ignore
/** The same, run what the project calls its sessions ("tox -e release"). */
const SESSION_RUNNERS: ReadonlySet<string> = new Set(["nox", "tox"]);

/** Programs that do many things: what may be repeated, by the words after the options. */
const REPEATABLE_SUBCOMMANDS: Readonly<Record<string, RegExp>> = {
  biome: /^(?:check|ci|format|lint)\b/,
  bundle: /^install\b/,
  cargo: /^(?:add|bench|build|check|clean|clippy|doc|fetch|fmt|nextest|test)\b/,
  cypress: /^run\b/,
  dart: /^(?:analyze|compile|fix|format|pub get|test)\b/,
  deno: /^(?:check|fmt|lint|test)\b/,
  docker: /^(?:(?:buildx|compose|image) )?build\b/,
  "docker-compose": /^build\b/,
  elm: /^make\b/,
  dotnet: /^(?:build|clean|format|pack|publish|restore|test)\b/,
  flutter: /^(?:analyze|build|pub get|test)\b/,
  git: /^(?:add|config|fetch|init)\b/,
  go: /^(?:build|fmt|generate|get|mod|test|vet)\b/,
  meson: /^(?:compile|setup|test)\b/,
  pip: /^install\b/,
  pod: /^install\b/,
  poetry: /^(?:check|install|lock|sync)\b/,
  uv: /^(?:lock|pip install|sync)\b/,
};

/** How "dotnet publish" makes its folder. Any other word with "publish" in it says where it goes. */
const DOTNET_FORM = /publish(?:aot|dir|readytorun|singlefile|trimmed)/gi;

/** Run a script the project names: `npm test`, `yarn workspace app build`. */
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["bun", "composer", "npm", "pnpm", "yarn"]);
/** Run every target they are given. */
const TARGET_RUNNERS: ReadonlySet<string> = new Set([
  "ant", "gmake", "gradle", "gradlew", "grunt", "gulp", "inv", "invoke", "just", "mage", "make",
  "mvn", "mvnw", "ninja", "rake", "sbt", "task",
]); // prettier-ignore
/** Of those, the ones that build when given no target at all. */
const BUILDS_BY_DEFAULT: ReadonlySet<string> = new Set(["gmake", "make", "ninja"]);
/** Run the task named first; the words after it say on what. */
const TASK_RUNNERS: ReadonlySet<string> = new Set([
  "artisan", "astro", "bazel", "bazelisk", "gatsby", "hatch", "lerna", "manage.py", "mix", "next",
  "ng", "nuxt", "nx", "parcel", "playwright", "rails", "react-scripts", "setup.py", "swift", "turbo",
  "vite", "vue-cli-service", "zig",
]); // prettier-ignore
/** Of those, the first word with which they run every task they are given. */
const RUNS_ALL_TASKS: Readonly<Record<string, RegExp>> = {
  lerna: /^run$/,
  nx: /^(?:affected|run-many)$/,
  turbo: /^/,
  zig: /^build$/,
};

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

/**
 * What a script or target may say it does, for it to be a test or a check ...
 *
 * A name is trusted only when every word in it is known: a word that is not may be a second
 * deed ("build:ship", "test:charge").
 */
const TEST_WORD =
  /^(?:benchmarks?|checks?|ci|coverage|e2e|fmt|format|integration|lint|smoke|specs?|tests?|testing|tsc|typecheck|unit|unittests?|validate|verify)$/;
/** ... or a build. */
const BUILD_WORD = /^(?:assemble|[bs]?dist|builds?|bundle|compile)$/;
/** Behind these "release" says how, as "debug" does. Anywhere else it is a deed ("release:test"). */
const HAS_RELEASE_MODE = /^(?:assemble|builds?|bundle|compile|tests?)$/;
/** How a build is made. A test with one of these may be run against that very place. */
const PLACE_WORD = /^(?:prod|production|staging)$/;
/** An address given to a test, unless it is on this computer: "--base-url=https://shop.example". */
const PLACE_ADDRESS = /(?:^|=)https?:\/\/(?!localhost\b|127\.|0\.0\.0\.0|\[::1\])/i;
/** What says how, for what or on which part that is done, and nothing more. */
const DETAIL_WORDS: ReadonlySet<string> = new Set([
  "aab", "acceptance", "all", "android", "api", "apk", "app", "apps", "arm", "assets", "backend",
  "browser", "cached", "changed", "chrome", "chromium", "cjs", "clean", "client", "code",
  "common", "components", "config", "connected", "core", "css", "current", "darwin", "debug",
  "default", "deps", "desktop", "dev", "development", "docs", "dts", "electron", "esm", "fast",
  "files", "firefox", "fix", "force", "frontend", "full", "functional", "go", "header", "headers",
  "headless", "html", "imports", "instrumented", "ios", "java", "js", "json", "jsx", "kotlin",
  "lib", "libs", "links", "linux", "local", "mac", "macos", "main", "md", "minified", "mobile",
  "modules", "native", "node", "once", "only", "osx", "package", "packages", "parallel",
  "preload", "project", "py", "python", "quick", "react", "regression", "release", "renderer",
  "root", "run", "runner", "rust", "safari", "schema", "scripts", "scss", "server", "shared",
  "single", "size", "snapshot", "snapshots", "source", "sources", "spelling", "src", "staged",
  "storybook", "strict", "style", "styles", "suite", "swift", "system", "ts", "tsx", "types",
  "ui", "umd", "visual", "vue", "wasm", "watch", "web", "webkit", "wheel", "win", "windows",
  "workspace", "workspaces", "write",
]); // prettier-ignore
/** A version, a size or a count: "node20", "x64", "py311". */
const NUMBER_WORD = /^(?:arm|e|es|net|node|py|python|v|x)?\d+$/;
/** What it may not say beside that: "build:deploy" and "test:email" do more. */
const MORE_WORD =
  /^(?:delet|deploy|drop$|e?mail|export(?!s)|install|migrat|notif|post$|publish|purge|push|record$|registry$|releas|remov|reset|restart|seed|send|serve$|start|submit|transfer|upload)/;
/** Joins two deeds in one name, each of which has to be a test or a build: "test-and-commit". */
const JOINING_WORD = /^(?:and|n|then)$/;
/** Targets every makefile has, which only make or clear away what a build makes. */
const BUILD_TARGET = /^(?:all|clean|package)$/;
/** What a build or a package manager makes and can make again. */
const MADE_FOLDER =
  /^(?:\.cache|\.next|\.nuxt|\.pytest_cache|\.turbo|__pycache__|build|coverage|dist|node_modules|out|target)$/;

/** A file that tests what the rest of its name says: "test_upload.py" uploads nothing for good. */
const TEST_FILE =
  /^test_.+\.(?:py|rb)$|_(?:spec|test)\.(?:exs|py|rb)$|\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const TEST_FOLDER = /^(?:__tests__|e2e|specs?|tests?)$/i;
const SCRIPT_ENDING = /\.(?:[cm]?[jt]s|bash|bat|cmd|lua|php|pl|ps1|py|rb|sh|zsh)$/i;
/** Where the programs of the system are, which are the same ones by their name alone. */
export const SYSTEM_FOLDER = /^\/(?:usr\/)?(?:local\/)?s?bin\/[^/]+$/;
/** Hand an interpreter code to run in place of a script. */
const CODE_OPTION = /^(?:-[a-zA-Z]*[ceEp]|--(?:command|eval|print))$/;
/** Files that only set up the shell reading them. */
const SHELL_SETUP =
  /^(?:activate(?:\.\w+)?|\.env(?:\.\w+)*|env|\.\w*(?:profile|rc)|profile|(?:ba|z)shrc|nvm\.sh)$/i;
/** The same on Windows, where it is run like a program ("venv\\Scripts\\activate"). */
const WINDOWS_SETUP = /[\\/]scripts[\\/]activate(?:\.(?:bat|ps1))?$/i;

const SETTING = /^[A-Za-z_]\w*=/;

function isOption(word: string): boolean {
  return word.startsWith("-") && word !== "-";
}

function baseName(word: string): string {
  return word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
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
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** True for a name or an option with a deed of its own in it; `hasReleaseMode`: see above. */
function saysMore(text: string, hasReleaseMode = false): boolean {
  // "-Ppublish": the letter is the option.
  return wordsIn(text.replace(/^-[A-Z](?=[a-z])/, "")).some(
    (word) => MORE_WORD.test(word) && !(hasReleaseMode && word === "release"),
  );
}

/** "/t:Publish", as msbuild takes its options beside "-t:Publish". */
const SLASH_OPTION = /^\/[a-z]+:/i;

/** True when an option or a setting tells a test or a build to do more: "--push", "PUBLISH=1". */
function isToldMore(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      (isOption(arg) || arg.includes("=") || SLASH_OPTION.test(arg)) &&
      saysMore(arg.replace(DOTNET_FORM, ""), true),
  );
}

/** The same of what is set for it. A path or an address in there says nothing: "PATH=/opt/send". */
function isSetToMore(settings: readonly string[]): boolean {
  return isToldMore(
    settings.map((setting) => {
      const value = setting.indexOf("=") + 1;
      return /[\\/]/.test(setting.slice(value)) ? setting.slice(0, value) : setting;
    }),
  );
}

function isTestWord(word: string): boolean {
  return TEST_WORD.test(word) || CHECKING_PROGRAMS.has(word);
}

function isBuildWord(word: string): boolean {
  return BUILD_WORD.test(word) || BUILDING_PROGRAMS.has(word);
}

function isTaskWord(word: string): boolean {
  return isTestWord(word) || isBuildWord(word);
}

/** True for "prod", "--env=prod", "STAGE=prod" and an address that is not on this computer. */
function saysPlace(word: string): boolean {
  return PLACE_WORD.test(word.slice(word.lastIndexOf("=") + 1)) || PLACE_ADDRESS.test(word);
}

/** True where "release", when it is one of these words, says how something is built. */
function hasReleaseMode(words: readonly string[]): boolean {
  const release = words.indexOf("release");
  const before = release < 0 ? words : words.slice(0, release);
  return before.some((word) => HAS_RELEASE_MODE.test(word));
}

/** True for a name with no word in it that could be a deed of its own. */
function isClearName(name: string, isOfBuild: boolean): boolean {
  return wordsIn(name).every(
    (word) =>
      isTaskWord(word) ||
      DETAIL_WORDS.has(word) ||
      NUMBER_WORD.test(word) ||
      TASK_RUNNERS.has(word) ||
      (isOfBuild && PLACE_WORD.test(word)),
  );
}

/** What a script or target does, going by every word it is called by. */
function nameKind(name: string): CommandKind {
  // It mostly clears away what a build made; what else, only the project knows.
  if (name === "clean") return "unsure";
  const deeds: string[][] = [[]];
  for (const word of wordsIn(name)) {
    if (JOINING_WORD.test(word)) deeds.push([]);
    else deeds.at(-1)?.push(word);
  }
  return heaviest(
    deeds.map((words): CommandKind => {
      const deed = words.join(" ");
      const tasks = words.filter(isTaskWord);
      if (tasks.length === 0 || saysMore(deed, hasReleaseMode(words))) return "change";
      // "ci" alone says where it runs, and not what.
      const saysWhat = tasks.some((word) => word !== "ci");
      return saysWhat && isClearName(deed, tasks.some(isBuildWord)) ? "again" : "unsure";
    }),
  );
}

/** One word that could name another task: no path, no pattern, no setting. */
const PLAIN_WORD = /^-{0,2}[\p{L}\p{N}_:-]+$/u;

/** An option of one letter with the word after it: "-p always". */
const SHORT_OPTION = /(?:^|\s)-[a-z][\s=]([\p{L}\p{N}_:][\p{L}\p{N}_:-]*)(?=\s|$)/giu;

/** A build with what it is told. One letter says nothing, so there it is the word after it. */
function buildKind(args: readonly string[]): CommandKind {
  if (args.some((arg) => saysMore(arg, true))) return "change";
  const told = [...args.join(" ").matchAll(SHORT_OPTION)];
  return told.every(([, value = ""]) => isClearName(value, true)) ? "again" : "unsure";
}

/** A task with the words after it. A test runs on them; a build can be told to do more. */
function taskKind(name: string, rest: readonly string[]): CommandKind {
  const kind = nameKind(name);
  if (kind !== "again") return kind;
  const words = wordsIn(name);
  if (!words.some(isTestWord)) return buildKind(rest);
  const hasMode = hasReleaseMode(words);
  const isTold = (word: string): boolean => PLAIN_WORD.test(word) && saysMore(word, hasMode);
  const isPlace = !words.some(isBuildWord) && rest.some(saysPlace);
  return isPlace || rest.some(isTold) ? "unsure" : "again";
}

/** Curl's options for showing an answer: how it is asked for, waited for and printed. */
const CURL_LOOKS =
  /^(?:-[fgikLsSvI46]+|--(?:compressed|fail|head|include|insecure|location|show-error|silent|verbose))$/;
const CURL_LOOKS_WITH_VALUE =
  /^(?:-[HAmw]|--(?:connect-timeout|header|max-time|retry|user-agent|write-out))$/;

/**
 * An address that is only there to be read: a front page, a file, "how are you". Any other may
 * switch or order something as it is opened, whatever it is called.
 */
const LOOKING_ADDRESS =
  /^(?:https?:\/\/)?(?:[\w.:[\]-]+\/?|[^/?#\s]+(?:\/[\w.~-]+)*\/(?:alive|health(?:z|[-_]?check)?|livez|metrics|ping|readyz?|status|version|[\w-][\w.-]*\.(?:css|gif|html?|ico|jpe?g|js|json|map|md|png|svg|txt|xml))\/?)$/i;

/** A plain GET that keeps nothing is judged by its address; told anything else, it is a change. */
function curlKind(args: readonly string[]): CommandKind {
  const addresses: CommandKind[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at] ?? "";
    const next = args[at + 1] ?? "";
    const discards = /^(?:-[sS]*o|--output)$/.test(word) && /^(?:-|\/dev\/null|nul)$/i.test(next);
    const gets = /^(?:-[sS]*X|--request)$/.test(word) && /^(?:GET|HEAD)$/.test(next);
    if (discards || gets || CURL_LOOKS_WITH_VALUE.test(word)) at += 1;
    else if (!isOption(word)) {
      addresses.push(saysMore(word) ? "change" : LOOKING_ADDRESS.test(word) ? "look" : "unsure");
    } else if (!CURL_LOOKS.test(word)) return "change";
  }
  // Behind `xargs` the address comes from somewhere else.
  return addresses.length === 0 ? "unsure" : heaviest(addresses);
}

/** In an awk program: it starts something, or writes a file. One read from a file is not known. */
const AWK_DOES_MORE =
  /inplace|system\s*\(|getline|\|&?\s*"|"\s*\||print[^;}\n]*[|>]|^(?:-[Efil]|--(?:exec|file|include|load))/;

/** Longer than any that is typed, and than the search above should go through. */
const MAX_AWK_CHARS = 4_096;

/**
 * A sed script of commands that only print, skip or replace: numbers, /patterns/, s and y, and
 * single letters. "e" starts a program, "w" writes a file, and neither is among them.
 */
const SED_LOOKS =
  /^(?:[\s;{}\d$,!~+=pdqDNGgHhxnPlIiMm]|\/(?:\\.|[^/\\])*\/|[sy]([^\w\s\\])(?:\\.|(?!\1)[^\\])*\1(?:\\.|(?!\1)[^\\])*\1)*$/s;
const SED_OPTION =
  /^(?:-[nErsuz]+|--(?:null-data|posix|quiet|regexp-extended|separate|silent|unbuffered))$/;

function sedLooks(args: readonly string[]): boolean {
  let hasScript = false;
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at] ?? "";
    const isScriptNext = /^(?:-[nErsuz]*e|--expression)$/.test(word);
    if (isScriptNext) at += 1;
    else if (isOption(word)) {
      if (!SED_OPTION.test(word)) return false;
      continue;
    } else if (hasScript) continue;
    if (!SED_LOOKS.test(args[at] ?? "")) return false;
    hasScript = true;
  }
  return true;
}

function onlyLooks(program: string, args: readonly string[]): boolean {
  // "export PUBLISH=1" is told to everything after it.
  if (LINE_SETTINGS.has(program)) return !isSetToMore(args);
  const changes = Object.hasOwn(CHANGES_WITH, program) ? CHANGES_WITH[program] : undefined;
  if (args.some((arg) => changes?.test(arg))) return false;
  if (LOOKING_PROGRAMS.has(program) || LOOKING_CMDLET.test(program)) return true;
  if (READONLY_SNAPSHOT_SAFE_BINS.has(program)) return validateReadOnlyBinArgs(program, args);
  switch (program) {
    case "awk":
    case "gawk":
      return !args.some((arg) => arg.length > MAX_AWK_CHARS || AWK_DOES_MORE.test(arg));
    case "sed":
      return sedLooks(args);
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

/** Start it as someone else. */
const AS_SOMEONE_ELSE: ReadonlySet<string> = new Set(["doas", "sudo"]);

/** A deed, and what it was told beyond that. */
export interface ToldDeed {
  readonly words: readonly string[];
  readonly told: readonly string[];
}

/**
 * Takes apart what a command does and what may as well be left out or put another way when the
 * same is done again: who does it, and more words for something that is named as a deed already
 * ("git push origin main", "npm publish --access public"). A script run by any package manager is
 * the same script.
 */
export function toldApart(command: readonly string[]): ToldDeed {
  const inner = unwrapped(command, AS_SOMEONE_ELSE)?.words ?? command;
  const by = command.slice(0, command.length - inner.length);
  const [first = "", ...args] = inner;
  const isScript = PACKAGE_RUNNERS.has(programName(first));
  const rest = isScript && /^run(?:-script)?$/.test(args[0] ?? "") ? args.slice(1) : args;
  const [verb = "", ...more] = rest;
  const words = [isScript ? "npm" : first];
  return !isOption(verb) && saysMore(verb) && !INTERPRETERS.has(programName(first))
    ? { words: [...words, verb], told: [...by, ...more] }
    : { words: [...words, ...rest], told: by };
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

function packageRunnerKind(program: string, args: readonly string[]): CommandKind {
  let words = operands(args);
  if (words[0] === "workspace") words = words.slice(2);
  const isNamed = words[0] === "run" || words[0] === "run-script";
  if (isNamed) words = words.slice(1);
  else if (args.length === 0 || /^(?:add|ci|i|install)$/.test(words[0] ?? "")) return "again";
  const [script = "", ...rest] = words;
  if (/^(?:t|tst)$/.test(script)) return "again";
  const said = taskKind(script, args.slice(args.lastIndexOf(script) + 1));
  // All but npm also start a program the project has installed: "yarn jest".
  const startsPrograms = !isNamed && program !== "npm" && !PACKAGE_RUNNERS.has(script);
  return startsPrograms ? lightest([said, programKind(script, rest)]) : said;
}

function targetsKind(program: string, args: readonly string[]): CommandKind {
  const targets = operands(args).filter((word) => !word.includes("=") && !/^\d+$/.test(word));
  if (targets.length === 0) {
    return BUILDS_BY_DEFAULT.has(program) && !args.some((arg) => saysMore(arg))
      ? "again"
      : "change";
  }
  // Maven's "install" puts what it built in this account's own store, where a build looks.
  const isMaven = program === "mvn" || program === "mvnw";
  const isGradle = program === "gradle" || program === "gradlew";
  const told: CommandKind = isToldMore(args) ? "unsure" : "again";
  return heaviest([
    told,
    ...targets.map((target) => {
      if (BUILD_TARGET.test(target) || (isMaven && target === "install")) return "again";
      // ":payments:test" is the test of the part called "payments".
      return nameKind(isGradle ? (target.split(":").at(-1) ?? "") : target);
    }),
  ]);
}

function runnerKind(program: string, args: readonly string[]): CommandKind {
  const words = operands(args);
  const [first = "", ...others] = words;
  if (Object.hasOwn(RUNS_ALL_TASKS, program) && RUNS_ALL_TASKS[program]?.test(first)) {
    const tasks = /^(?:affected|run|run-many)$/.test(first) ? others : words;
    for (const arg of args) {
      const given = /^--targets?=(.+)$/.exec(arg)?.[1];
      if (given !== undefined) tasks.push(given);
    }
    return tasks.length === 0 ? "change" : heaviest(tasks.map(nameKind));
  }
  const task = words.find((word) => word !== "run") ?? "";
  // "nx run payments:test" is the test of the part called "payments".
  const name = program === "nx" ? task.replace(/^[^:]*:(?=.)/, "") : task;
  return taskKind(name, args.slice(args.indexOf(task) + 1));
}

function sessionsKind(args: readonly string[]): CommandKind {
  if (args.some((arg) => saysMore(arg))) return "change";
  return operands(args).every((session) => isClearName(session, false)) ? "again" : "unsure";
}

/** The folders and files "rm" and its like are told to remove. */
function removedFolders(program: string, args: readonly string[]): string[] {
  const end = args.indexOf("--");
  return args
    .filter(
      (word, at) =>
        (end >= 0 && at > end) ||
        (!isOption(word) && (program === "rm" || !/^\/[fsq]$/i.test(word))),
    )
    .map((folder) => folder.replace(/(?<=[^\\/])[\\/]+$/, ""));
}

/** True for a program that leaves things as they are when it is run again just so. */
function isRepeatable(program: string, args: readonly string[]): boolean {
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
      const folders = removedFolders(program, args);
      return folders.length > 0 && folders.every((folder) => MADE_FOLDER.test(baseName(folder)));
    }
  }
  const table = Object.hasOwn(REPEATABLE_SUBCOMMANDS, program) && REPEATABLE_SUBCOMMANDS[program];
  return table ? table.test(operands(args).join(" ")) && !isToldMore(args) : false;
}

/** The kind of a program that does more than look, by what it is and what it is told. */
function programKind(program: string, args: readonly string[]): CommandKind {
  if (CHECKING_PROGRAMS.has(program)) return args.some(saysPlace) ? "unsure" : "again";
  if (isRepeatable(program, args)) return "again";
  if (BUILDING_PROGRAMS.has(program)) return buildKind(args);
  if (SESSION_RUNNERS.has(program)) return sessionsKind(args);
  if (TARGET_RUNNERS.has(program)) return targetsKind(program, args);
  if (TASK_RUNNERS.has(program)) return runnerKind(program, args);
  return PACKAGE_RUNNERS.has(program) ? packageRunnerKind(program, args) : "change";
}

/** A script of the project's own, judged by what it is called: "tests/run.js", "build.sh". */
function scriptKind(path: string, args: readonly string[]): CommandKind {
  const file = baseName(path);
  if (TEST_FILE.test(file)) return "again";
  const name = file.replace(SCRIPT_ENDING, "");
  // Only below the folder the line runs in: a project may itself be kept in one called "test".
  const isAbsolute = /^(?:[\\/~]|[A-Za-z]:)/.test(path);
  const inTests =
    !isAbsolute &&
    path
      .split(/[\\/]/)
      .slice(0, -1)
      .some((part) => TEST_FOLDER.test(part));
  const said = taskKind(inTests ? `test ${name}` : name, args);
  // What it makes of the words it is given is its own affair.
  const isOfBuild = wordsIn(name).some(isBuildWord);
  const isTold = args.some(
    (word) => !isOption(word) && PLAIN_WORD.test(word) && !isClearName(word, isOfBuild),
  );
  return lightest([
    said === "again" && isTold ? "unsure" : said,
    // A tool that is itself such a file: "node_modules/vitest/vitest.mjs", "setup.py".
    programKind(programName(name), args),
    programKind(file.toLowerCase(), args),
  ]);
}

/**
 * The kind of one simple command (see `CommandKind`), given as its words and the settings it is
 * started with. "PUBLISH=1 npm run build" is told as much as "npm run build -- --publish" is.
 */
export function commandKind(
  words: readonly string[],
  settings: readonly string[] = [],
): CommandKind {
  const kind = kindOfWords(words);
  if (kind !== "again") return kind;
  const isPlace = settings.some(saysPlace) && !words.flatMap(wordsIn).some(isBuildWord);
  return isPlace || isSetToMore(settings) ? "unsure" : "again";
}

function kindOfWords(words: readonly string[]): CommandKind {
  const inner = unwrapped(words, TRANSPARENT) ?? unwrapped(words, REPEATERS);
  if (inner !== null) return commandKind(inner.words, inner.settings);
  const [first, ...args] = words;
  // Settings alone, or `env` with nothing to start.
  if (first === undefined) return "look";
  const program = programName(first);
  const byPath = /[\\/]/.test(first) && !SYSTEM_FOLDER.test(first);
  if (!byPath && (isReadOnlyWords([first, ...args]) || onlyLooks(program, args))) return "look";
  if (WINDOWS_SETUP.test(first)) return "look";
  if (!byPath && program === "curl") return curlKind(args);
  const launched = launchedBy(program, args);
  if (launched !== null) {
    const [name, ...rest] = launched;
    if (name === undefined) return "change";
    // It may be a script of the project's: "pdm run test" is not the shell's own `test`.
    const said = taskKind(name, rest);
    const kind = said === "again" ? said : lightest([said, commandKind(launched)]);
    // "cross-env PUBLISH=1 npm run build"
    const before = args.slice(0, args.length - launched.length);
    return kind === "again" && isSetToMore(before) ? "unsure" : kind;
  }
  const kind = programKind(program, args);
  if (kind !== "change") return kind;
  if (INTERPRETERS.has(program)) {
    const [script, ...rest] = fromFirstOperand(args, INTERPRETER_OPTIONS);
    const options = args.slice(0, args.length - rest.length);
    if (options.some((option) => CODE_OPTION.test(option))) return "change";
    if (script !== undefined) return scriptKind(script, rest);
  }
  const isScript = byPath || SCRIPT_ENDING.test(first);
  return isScript ? scriptKind(first, args) : "change";
}

/** Told to work in another folder than the one it is started in: that one, or the word after it. */
const ELSEWHERE = /^(?:-C|--(?:cwd|dir|directory|prefix|project-dir))(?:=(.+))?$/;

/** They take away the files and folders they are told. */
export const REMOVES = /^(?:del|erase|rd|remove-item|ri|rm|rmdir)$/;
/** They may be told of a build folder, and put nothing of their own in one. */
const BUILDS_NOTHING_HERE = /^(?:chmod|docker|docker-compose|git|md|mkdir|touch)$/;
const CLEARS_NOTHING = { paths: [], isCertain: false } as const;

/** What a command takes away: what it names, or folders with the mark below behind them. */
export interface Clearing {
  readonly paths: readonly string[];
  /** False for a build: it may make room first for what it makes. */
  readonly isCertain: boolean;
}
/** In `Clearing`: whatever a build makes in the folder before it, or else where the command runs. */
const EVERY_OUTPUT = "*";

/** What a command takes away of what is there when it starts. */
export function clearedBy(words: readonly string[]): Clearing {
  const inner = unwrapped(words, TRANSPARENT) ?? unwrapped(words, REPEATERS);
  if (inner !== null) return clearedBy(inner.words);
  const [first = "", ...args] = words;
  const program = programName(first);
  // What does it is the script or the program that is started: "node scripts/build.js".
  const started =
    launchedBy(program, args) ??
    (INTERPRETERS.has(program) ? fromFirstOperand(args, INTERPRETER_OPTIONS) : []);
  if (started.length > 0) return clearedBy(started);
  if (CHECKING_PROGRAMS.has(program)) return CLEARS_NOTHING;
  if (REMOVES.test(program)) {
    // Of "dist/*" and "*" it is the folder.
    const paths = removedFolders(program, args).map(
      (path) => path.replace(/(?:^|(?<=.)[\\/])\*$/, "") || ".",
    );
    return { paths, isCertain: true };
  }
  const said = [baseName(first).replace(SCRIPT_ENDING, ""), ...operands(args)]
    .filter((word) => PLAIN_WORD.test(word))
    .flatMap(wordsIn);
  const isCertain = said.includes("clean");
  const isBuild =
    !BUILDS_NOTHING_HERE.test(program) &&
    (said.some(isBuildWord) || (BUILDS_BY_DEFAULT.has(program) && operands(args).length === 0));
  if (!isCertain && !isBuild) return CLEARS_NOTHING;
  const elsewhere = args.flatMap((arg, at) => {
    const told = ELSEWHERE.exec(arg);
    const folder = told && (told[1] ?? args[at + 1]);
    return folder ? [`${folder.replace(/(?<![\\/])[\\/]+$/, "")}/${EVERY_OUTPUT}`] : [];
  });
  return { paths: elsewhere.length > 0 ? elsewhere : [EVERY_OUTPUT], isCertain };
}
