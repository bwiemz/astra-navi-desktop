import { isReadOnlyWords, parseSimpleCommandLine } from "./shell.ts";

/**
 * Which commands only test, check or build. Running one again is what anyone does after a
 * fix, so it needs no more thought than the first run did; anything not recognised here
 * counts as a command that may change something for good.
 */

/** Programs that do nothing else, whatever they are given. */
const CHECK_PROGRAMS: ReadonlySet<string> = new Set([
  "ctest", "eslint", "flake8", "jest", "mocha", "mypy", "phpunit", "py.test", "pylint", "pyright",
  "pytest", "rspec", "shellcheck", "tsc", "unittest", "vitest",
]); // prettier-ignore

/** Programs that do many things, the first word after them saying which. */
const CHECK_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  biome: new Set(["check", "lint"]),
  cargo: new Set(["build", "check", "clippy", "nextest", "test"]),
  cmake: new Set(["--build"]),
  dart: new Set(["analyze", "compile", "test"]),
  deno: new Set(["check", "lint", "test"]),
  dotnet: new Set(["build", "test"]),
  flutter: new Set(["analyze", "build", "test"]),
  go: new Set(["build", "test", "vet"]),
  node: new Set(["--check", "--test"]),
  ruff: new Set(["check"]),
  swift: new Set(["build", "test"]),
};

/** Programs that run whatever scripts or targets the project names. */
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(["bun", "npm", "pnpm", "yarn"]);
const TARGET_RUNNERS: ReadonlySet<string> = new Set([
  "gmake", "gradle", "gradlew", "just", "make", "mvn", "mvnw", "ninja",
]); // prettier-ignore
/** Of those, the ones that build when given no target at all. */
const BUILDS_BY_DEFAULT: ReadonlySet<string> = new Set(["gmake", "make", "ninja"]);

/** Programs that only start the one named after them. */
const LAUNCHERS: readonly (readonly string[])[] = [
  ["npx", "--no-install"], ["npx", "--yes"], ["npx", "-y"], ["npx"], ["bunx"],
  ["pnpm", "exec"], ["yarn", "exec"], ["bundle", "exec"], ["poetry", "run"], ["uv", "run"],
  ["python", "-m"], ["python3", "-m"], ["py", "-m"], ["bash"], ["sh"], ["time"],
]; // prettier-ignore

/**
 * A script or target that says it only tests, checks or builds: the word itself, or the word
 * with a variant after a colon ("test:unit", "build:web").
 */
const CHECK_NAME =
  /^(?:assemble|build|check|compile|coverage|e2e|lint|test|tests|tsc|type-?check|verify)(?::[a-z0-9_-]+)*$/i;
/** Targets every makefile has, which only make or clear away what a build makes. */
const BUILD_TARGETS: ReadonlySet<string> = new Set(["all", "clean", "package"]);
/** What a variant may not say: "build:deploy" and "test:publish" do more than their first word. */
const DOES_MORE = /deploy|install|mail|migrat|notif|publish|push|release|seed|send|upload/i;

function isCheckName(name: string): boolean {
  return CHECK_NAME.test(name) && !DOES_MORE.test(name);
}

function isOption(word: string): boolean {
  return word.startsWith("-");
}

/** The program a word names: no folder, no Windows ending. */
function programName(word: string): string {
  return (word.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.(?:bat|cmd|exe)$/, "");
}

function withoutLauncher(words: readonly string[]): readonly string[] {
  const launcher = LAUNCHERS.find((parts) => parts.every((part, at) => words[at] === part));
  return launcher && words.length > launcher.length ? words.slice(launcher.length) : words;
}

/** `isCheckCommand` for one simple command, already split into words. */
export function isCheckWords(line: readonly string[]): boolean {
  // Settings in front of a command ("CI=1 npm test") are not its name.
  const named = line.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word));
  if (named < 0) return false;
  const [first = "", ...args] = withoutLauncher(line.slice(named));
  const program = programName(first);
  if (CHECK_PROGRAMS.has(program)) return true;
  if (Object.hasOwn(CHECK_SUBCOMMANDS, program)) {
    // "cmake --build . --target install" builds and then installs.
    return CHECK_SUBCOMMANDS[program]?.has(args[0] ?? "") === true && !args.includes("install");
  }
  if (PACKAGE_RUNNERS.has(program)) {
    const words = args.filter((word) => !isOption(word));
    const script = words[0] === "run" || words[0] === "run-script" ? words[1] : words[0];
    return script !== undefined && (script === "t" || isCheckName(script));
  }
  if (TARGET_RUNNERS.has(program)) {
    const targets = args.filter((word) => !isOption(word) && !word.includes("="));
    if (targets.length === 0) return BUILDS_BY_DEFAULT.has(program) && args.length === 0;
    return targets.every((target) => BUILD_TARGETS.has(target) || isCheckName(target));
  }
  // A script of the project's own, called by what it does: "./build.sh", "scripts/test.sh".
  return /[\\/]|\.(?:sh|ps1)$/.test(first) && isCheckName(program.replace(/\.(?:sh|ps1)$/, ""));
}

/**
 * The simple commands of a line, or null when it cannot be read with certainty. Where error
 * output goes ("2>&1") says nothing about what a line does, and cmd.exe's rules leave it unread.
 */
export function simpleCommandsOf(line: string): readonly string[][] | null {
  return parseSimpleCommandLine(line.trim().replace(/ 2>&1(?= |$)/g, ""))?.commands ?? null;
}

/**
 * True when a command line runs a test, a check or a build and nothing beside it that could
 * change anything else: "cd app && npm test 2>&1 | tail -20" does, "npm test && ./deploy.sh"
 * does not. A line that cannot be read with certainty is not one.
 */
export function isCheckCommand(command: string): boolean {
  let checks = 0;
  for (const words of simpleCommandsOf(command) ?? []) {
    if (isCheckWords(words)) checks += 1;
    else if (words[0] !== "cd" && !isReadOnlyWords(words)) return false;
  }
  return checks > 0;
}
