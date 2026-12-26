import { basename } from "node:path";
import type { ConstraintCheckResult, MissionNegativeConstraints } from "./missionConstraints.ts";
import { escapeRegExp, normalizePathForMatch, onOneLine, pathMatchesForbidden, plainPath, stripWrappingQuotes, withSlashes, wordsIn } from "./missionPaths.ts";
import { isReadOnlyCommand } from "./shell.ts";
import { analyzeCommandSnapshotTargets } from "./shellSnapshotTargets.ts";

/**
 * What a command line would do, held against the rules of a mission (`src/core/missionCommandRules.ts`).
 * It takes shells, wrappers and embedded calls apart, so that a forbidden command is found inside
 * another one.
 */

const COMMAND_WRAPPER_FLAGS_WITH_ARG = new Set([
  "-u", "-c", "-a", "-f", "-o", "-n", "-k", "-s", "-i", "-e", "--unset", "--chdir", "--adjustment",
  "--signal", "--kill-after", "--format", "--output", "--user", "--group",
]);

const EMBEDDED_EXEC_CALL_RE =
  /\b(?:execsync|execfilesync|execfile|exec|spawnsync|spawn|system|popen|subprocess\.(?:run|call|check_call|check_output|popen))\s*\(\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`)(?:\s*,\s*\[([^\]]{0,200})\])?/gi;

const EMBEDDED_EXEC_LIST_RE =
  /\b(?:subprocess\.(?:run|call|check_call|check_output|popen)|os\.exec[a-z]*|os\.spawn[a-z]*)\s*\(\s*\[([^\]]{1,240})\]/gi;

/** Flags whose next word is their value, so it is neither a subcommand nor a package. */
const PM_VALUE_FLAGS = new Set([
  "--prefix", "--dir", "--cwd", "--workspace", "--filter", "--package", "--registry", "--cache", "--userconfig", "--globalconfig",
  "--loglevel", "--omit", "--include", "--tag", "--otp", "--save-prefix", "--install-strategy", "--message", "--preid",
  "--tag-version-prefix", "-c", "-m",
]);

/**
 * Commands are compared in lower case, so `-C <folder>` is `-c` here. `-w` names a workspace to npm
 * and npx (`npm install -w packages/api`); to pnpm and yarn it only says "in the workspace root"
 * (`pnpm add -w lodash`), and what follows is a package.
 */
function packageManagerFlagTakesValue(manager: string, flag: string): boolean {
  if (flag === "-w") return manager === "npm" || manager === "npx";
  return PM_VALUE_FLAGS.has(flag);
}

export function normalizeCommandToken(raw: string): string {
  let cmd = onOneLine(stripWrappingQuotes(raw.trim())).toLowerCase();
  for (let pass = 0; pass < 8; pass += 1) {
    const before = cmd;
    cmd = cmd.replace(/^(?:[a-z_][a-z0-9_]*=\S+\s+)+/, "");
    const tokens = cmd.split(" ").filter(Boolean);
    if (tokens.length === 0) return "";
    const exe = basename(withSlashes(tokens[0] ?? "")).replace(/\.(?:exe|cmd|bat)$/i, "");
    tokens[0] = exe;
    if (
      exe === "env" || exe === "command" || exe === "exec" || exe === "nohup" ||
      exe === "time" || exe === "nice" || exe === "ionice" || exe === "stdbuf" ||
      exe === "timeout" || exe === "sudo" || exe === "doas" || exe === "setsid"
    ) {
      let i = 1;
      while (i < tokens.length) {
        const tok = tokens[i] ?? "";
        if (tok === "--") { i += 1; break; }
        if (/^[a-z_][a-z0-9_]*=/.test(tok) && (exe === "env" || exe === "sudo")) { i += 1; continue; }
        if (tok.startsWith("-")) {
          const skipArg = !tok.includes("=") && COMMAND_WRAPPER_FLAGS_WITH_ARG.has(tok);
          i += skipArg ? 2 : 1;
          continue;
        }
        if (exe === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(tok)) { i += 1; break; }
        break;
      }
      cmd = tokens.slice(i).join(" ").trim();
      if (cmd !== before) continue;
    }
    if (exe === "npm" || exe === "npx" || exe === "pnpm" || exe === "yarn") {
      const kept = [exe];
      // `yarn workspace api add x` is `yarn add x` in packages/api.
      let i = exe === "yarn" && tokens[1] === "workspace" && tokens.length > 3 ? 3 : 1;
      while (i < tokens.length) {
        const tok = tokens[i] ?? "";
        if (tok === "--") { kept.push(...tokens.slice(i)); break; }
        if (tok.startsWith("-") && kept.length === 1) {
          i += packageManagerFlagTakesValue(exe, tok) || (tok === "-p" && exe === "npx") || (tok === "-f" && exe === "pnpm") ? 2 : 1;
          continue;
        }
        kept.push(...tokens.slice(i));
        break;
      }
      cmd = kept.join(" ").trim();
    } else {
      cmd = tokens.join(" ").trim();
    }
    if (cmd === before) break;
  }
  return cmd;
}

/** Calls `visit` for each character of a shell text; `quote` is the quote it stands in, or "" outside. */
function scanShell(text: string, from: number, visit: (ch: string, i: number, quote: string) => number | "stop"): void {
  let quote = "";
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    const escaped = i > 0 && text[i - 1] === "\\";
    if (!escaped && (ch === "'" || ch === '"') && (quote === "" || quote === ch)) {
      quote = quote === "" ? ch : "";
      if (visit(ch, i, "'") === "stop") return;
      continue;
    }
    const next = visit(ch, i, quote);
    if (next === "stop") return;
    i = next;
  }
}

/** The place of the bracket that closes the one at `open`, or -1. */
function closingBracket(text: string, open: number): number {
  const opening = text[open] ?? "";
  const closing = opening === "(" ? ")" : "}";
  let depth = 0;
  let found = -1;
  scanShell(text, open, (ch, i, quote) => {
    if (quote === "" && ch === opening) depth += 1;
    else if (quote === "" && ch === closing) depth -= 1;
    if (depth > 0) return i;
    found = i;
    return "stop";
  });
  return found;
}

/** What `$(...)` and backticks run, which double quotes do not stop. */
function extractCommandSubstitutions(input: string): string[] {
  const found: string[] = [];
  scanShell(input, 0, (ch, i, quote) => {
    if (quote === "'" || input[i - 1] === "\\" || (ch !== "`" && !(ch === "$" && input[i + 1] === "("))) return i;
    const open = ch === "`" ? i : i + 1;
    const close = ch === "`" ? input.slice(open + 1).search(/(?<!\\)`/) + open + 1 : closingBracket(input, open);
    if (close <= open) return i;
    const inner = input.slice(open + 1, close).trim();
    if (inner) found.push(inner);
    return close;
  });
  return found;
}

const SHELL_CONTROL_LEAD_RE = /^(?:do|then|else|elif|if|while|until|!|time(?:\s+-p)?)\s+/i;

/** `f() { npm test`, `function f { npm test`: the body runs when `f` does. */
const SHELL_FUNCTION_LEAD_RE = /^(?:function\s+[\w-]+\s*(?:\(\s*\)\s*)?|[\w-]+\s*\(\s*\)\s*)(?=[{(])(?:\{\s+)?/;

/** `case $x in a) npm test`, and `b) npm test` for the next branch. The label is one word. */
const SHELL_CASE_BRANCH_RE = /^(?:case\s+.+?\s+in\s+\(?)?(?:[^()'"\s]|"[^"]*"|'[^']*')*\s*\)\s*(?=\S)/;

const FLAG_AHEAD_RE = /^-\S+\s+/;

/** `xargs -n1 npm install` runs `npm install <what it was given>`. */
function commandRunByXargs(part: string): string | null {
  const lead = /^(?:\/[\w./-]*\/)?xargs\s+/i.exec(part);
  if (!lead) return null;
  let rest = part.slice(lead[0].length);
  let placed = false;
  for (let flag = FLAG_AHEAD_RE.exec(rest); flag; flag = FLAG_AHEAD_RE.exec(rest)) {
    const name = flag[0].trim();
    if (/^(?:-[Ii]|--replace)/.test(name)) placed = true;
    rest = rest.slice(flag[0].length);
    if (/^-[InPLdsaE]$/.test(name)) rest = rest.replace(/^\S+\s*/, "");
  }
  return rest ? (placed ? rest : `${rest} {}`) : null;
}

function unwrapShellGrouping(part: string): string | null {
  let trimmed = part.trim();
  while (SHELL_CONTROL_LEAD_RE.test(trimmed)) {
    trimmed = trimmed.replace(SHELL_CONTROL_LEAD_RE, "").trim();
  }
  if (!trimmed) return null;
  if (!/^(?:\(|\{(?:\s|$))/.test(trimmed)) return null;
  const close = closingBracket(trimmed, 0);
  const inner = trimmed.slice(1, Math.max(1, close)).trim();
  // Redirections and "&" may stand behind a group: `(npm test) > out.log`.
  return inner && /^(?:$|\d*[<>]|2>&1|&)/.test(trimmed.slice(close + 1).trim()) ? inner : null;
}

function splitShellSubCommands(rawCommand: string, depth = 0): string[] {
  if (depth > 5) return [rawCommand.trim()];
  const parts: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < rawCommand.length; i += 1) {
    const ch = rawCommand[i] ?? "";
    const prev = i > 0 ? rawCommand[i - 1] ?? "" : "";
    const next = rawCommand[i + 1] ?? "";
    if (ch === "'" && !inDouble && prev !== "\\") {
      inSingle = !inSingle;
      buf += ch;
      continue;
    }
    if (ch === '"' && !inSingle && prev !== "\\") {
      inDouble = !inDouble;
      buf += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "(" && prev !== "\\") {
        parenDepth += 1;
        buf += ch;
        continue;
      }
      if (ch === ")" && prev !== "\\" && parenDepth > 0) {
        parenDepth -= 1;
        buf += ch;
        continue;
      }
      if (ch === "{" && prev !== "\\" && buf.trim() === "" && /\s/.test(next)) {
        braceDepth += 1;
        buf += ch;
        continue;
      }
      if (ch === "}" && prev !== "\\" && braceDepth > 0) {
        braceDepth -= 1;
        buf += ch;
        continue;
      }
      if (parenDepth === 0 && braceDepth === 0) {
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          if (buf.trim()) parts.push(buf.trim());
          buf = "";
          i += 1;
          continue;
        }
        // `npm test & git pull` is two commands; `2>&1` and `&>log` are one redirection each.
        const background = ch === "&" && prev !== ">" && prev !== "<" && next !== ">";
        if (ch === ";" || ch === "|" || ch === "\n" || background) {
          if (buf.trim()) parts.push(buf.trim());
          buf = "";
          continue;
        }
      }
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());

  const expanded: string[] = [];
  for (const part of parts) {
    expanded.push(part);
    const controlStripped = part.replace(SHELL_CONTROL_LEAD_RE, "").trim();
    if (controlStripped && controlStripped !== part) {
      expanded.push(...splitShellSubCommands(controlStripped, depth + 1));
    }
    for (const inner of [
      part.replace(SHELL_FUNCTION_LEAD_RE, ""),
      part.replace(SHELL_CASE_BRANCH_RE, ""),
      commandRunByXargs(part) ?? part,
    ]) {
      if (inner && inner !== part) expanded.push(...splitShellSubCommands(inner, depth + 1));
    }
    const groupedInner = unwrapShellGrouping(part);
    if (groupedInner) {
      expanded.push(...splitShellSubCommands(groupedInner, depth + 1));
    }
    for (const subCmd of extractCommandSubstitutions(part)) {
      expanded.push(...splitShellSubCommands(subCmd, depth + 1));
    }
    // `sudo sh -c '...'`, `timeout 60 bash -c '...'`: read past whatever only starts the shell.
    const wrappedMatch =
      /^(?:\/[\w./-]*\/)?(?:sh|bash|zsh|dash)\s+-[a-z]*c\s+(.+)$/i.exec(part) ??
      /^(?:sh|bash|zsh|dash)\s+-[a-z]*c\s+(.+)$/.exec(normalizeCommandToken(part)) ??
      /^(?:cmd(?:\.exe)?\s+\/c|powershell(?:\.exe)?\s+(?:-\w+\s+)*-command)\s+(.+)$/i.exec(part);
    if (wrappedMatch?.[1]) {
      // What follows the quoted script (`> log`, `< list`, its arguments) is not part of it.
      const quoted = /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")(?=\s)/.exec(wrappedMatch[1]);
      const script = quoted ? (quoted[1] ?? quoted[2] ?? "") : stripWrappingQuotes(wrappedMatch[1]);
      expanded.push(...splitShellSubCommands(script, depth + 1));
    }
    // Unwrap `bash Build.sh`, `sh ./Build.sh`, `pwsh -File Build.ps1` so forbidden script names match.
    const shellScriptMatch =
      /^(?:\/[\w./-]*\/)?(?:sh|bash|zsh|dash)\s+((?:\.\/)?[a-zA-Z0-9_./-]+\.sh(?:\s+.*)?)$/i.exec(part) ??
      /^(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-file\s+((?:\.\/)?[a-zA-Z0-9_./-]+\.ps1(?:\s+.*)?)$/i.exec(part);
    if (shellScriptMatch?.[1]) {
      expanded.push(...splitShellSubCommands(shellScriptMatch[1].trim(), depth + 1));
    }
    // Extract embedded shell/command strings inside node/python exec/spawn/system calls.
    for (const em of part.matchAll(EMBEDDED_EXEC_CALL_RE)) {
      const head = (em[1] ?? em[2] ?? em[3] ?? "").trim();
      if (!head) continue;
      const argTokens = (em[4] ?? "")
        .split(",")
        .map((t) => stripWrappingQuotes(t.trim()))
        .filter(Boolean);
      const combined = argTokens.length > 0 ? `${head} ${argTokens.join(" ")}` : head;
      expanded.push(...splitShellSubCommands(combined, depth + 1));
    }
    // Extract Python list-first-arg calls: `subprocess.run(['npm', 'test'])`, `os.execvp('rm', [...])`
    for (const lm of part.matchAll(EMBEDDED_EXEC_LIST_RE)) {
      const rawItems = lm[1] ?? "";
      const listTokens = rawItems
        .split(",")
        .map((t) => stripWrappingQuotes(t.trim()))
        .filter(Boolean);
      if (listTokens.length > 0) {
        expanded.push(...splitShellSubCommands(listTokens.join(" "), depth + 1));
      }
    }
  }
  return expanded;
}

const SCRIPT_RUNNERS = new Set([
  "node", "deno", "bun", "python", "python3", "ruby", "perl", "php", "bash", "sh", "zsh", "pwsh", "powershell",
]);
const NETWORK_SCRIPT_STEM_RE =
  /^(?:fetch|download|upload|scrape|crawl|crawler|curl|wget|http[_-]?client|api[_-]?client|sync[_-]?remote|webhook)(?:[._-][a-z0-9_.-]*)?$/i;
const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|py|rb|pl|php|sh|ps1)$/i;

function isNetworkInvokingScriptCommand(normSubCmd: string): boolean {
  const tokens = normSubCmd.split(" ").filter(Boolean);
  const runner = tokens[0] ?? "";
  if (!SCRIPT_RUNNERS.has(runner)) return false;
  for (let i = 1; i < tokens.length; i += 1) {
    const rawTok = stripWrappingQuotes(tokens[i] ?? "");
    if (!rawTok || rawTok.startsWith("-")) continue;
    const base = basename(withSlashes(rawTok));
    if (!SCRIPT_EXT_RE.test(base)) continue;
    const stem = base.replace(SCRIPT_EXT_RE, "");
    if (NETWORK_SCRIPT_STEM_RE.test(stem)) return true;
  }
  return false;
}

function hasPackageManagerPositionalArgs(normSubCmd: string): boolean {
  const tokens = normSubCmd.split(" ").filter(Boolean);
  let i = 2; // skip `<pm> <subcommand>`
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (tok === "--") return i + 1 < tokens.length;
    if (tok.startsWith("-")) {
      i += packageManagerFlagTakesValue(tokens[0] ?? "", tok) ? 2 : 1;
      continue;
    }
    return true;
  }
  return false;
}

const MANIFESTS: Readonly<Record<string, readonly [manifest: string, ...locks: string[]]>> = {
  npm: ["package.json", "package-lock.json"],
  pnpm: ["package.json", "pnpm-lock.yaml"],
  yarn: ["package.json", "yarn.lock"],
  bun: ["package.json", "bun.lockb", "bun.lock"],
  cargo: ["Cargo.toml", "Cargo.lock"],
  poetry: ["pyproject.toml", "poetry.lock"],
  uv: ["pyproject.toml", "uv.lock"],
};
const CHANGES_DEPENDENCIES_RE =
  /^(?:npm\s+(?:add|uninstall|remove|rm|un|update|up|upgrade|pkg\s+(?:set|delete|fix))|pnpm\s+(?:add|remove|rm|up|update)|yarn\s+(?:add|remove|up|upgrade)|bun\s+(?:add|remove|rm|update)|cargo\s+(?:add|remove|rm)|(?:poetry|uv)\s+(?:add|remove))\b/;
const INSTALLS_RE = /^(?:(?:npm|pnpm|bun)\s+(?:i|install)|yarn\s+install)\b/;
const LOCK_KEPT_RE = /^npm\b.*\s(?:--no-package-lock|--package-lock=false)\b|^(?:pnpm|yarn|bun)\b.*\s--frozen-lockfile\b|^yarn\b.*\s--immutable\b/;
/** `yarn version check` only looks; `yarn version --patch` and `yarn version patch` both write. */
const SETS_VERSION_RE = /^(?:(?:npm|pnpm)\s+version\b|yarn\s+version\b(?!\s+check\b))/;
const NEW_VERSION_FLAG_RE = /^yarn\b.*\s--(?:new-version|major|minor|patch|premajor|preminor|prepatch|prerelease)\b/;

/** The manifest and lockfiles a package manager writes without naming them. */
function implicitPathsMutatedByPackageManager(normSubCmd: string): readonly string[] {
  const manager = /^\w+/.exec(normSubCmd)?.[0] ?? "";
  const files = MANIFESTS[manager];
  if (!files || /\s--dry-run\b/.test(normSubCmd)) return [];
  if (CHANGES_DEPENDENCIES_RE.test(normSubCmd)) return files;
  const names = hasPackageManagerPositionalArgs(normSubCmd);
  if (SETS_VERSION_RE.test(normSubCmd)) return names || NEW_VERSION_FLAG_RE.test(normSubCmd) ? files : [];
  if (!INSTALLS_RE.test(normSubCmd)) return [];
  const [manifest, ...locks] = files;
  // Without a package named, an installation leaves the manifest alone. `npm ci` writes neither.
  const saves = names && manager !== "yarn" && !(manager === "npm" && /\s(?:--no-save|--save=false)\b/.test(normSubCmd));
  const keepsLock = LOCK_KEPT_RE.test(normSubCmd) && (manager === "npm" || !saves);
  return [...(saves ? [manifest] : []), ...(keepsLock ? [] : locks)];
}

const KIND_RES: Readonly<Record<string, RegExp>> = {
  test: /^(?:npm\s+(?:test|t|run\s+test(?::[a-z0-9_-]+)?)|pnpm\s+(?:test|run\s+test|dlx\s+vitest)|yarn\s+(?:test|run\s+test|dlx\s+vitest)|(?:npx\s+)?(?:vitest|pytest|jest|mocha)|cargo\s+test|go\s+test|dotnet\s+test|node\s+--test)\b/,
  lint: /^(?:npm\s+run\s+lint(?::[a-z0-9_-]+)?|pnpm\s+(?:lint|run\s+lint)|yarn\s+(?:lint|run\s+lint)|(?:npx\s+)?eslint)\b/,
  typecheck: /^(?:npm\s+run\s+typecheck(?::[a-z0-9_-]+)?|pnpm\s+(?:typecheck|run\s+typecheck)|yarn\s+(?:typecheck|run\s+typecheck)|(?:npx\s+)?tsc)\b/,
  build: /^(?:npm\s+run\s+build(?::[a-z0-9_-]+)?|pnpm\s+(?:build|run\s+build)|yarn\s+(?:build|run\s+build)|cargo\s+build|dotnet\s+build|msbuild|(?:npx\s+)?tsc)\b/,
  blender: /^(?:blender|blender-launcher)\b/,
  unity: /^(?:unity|unity-editor|unityhub)\b/,
  unreal: /^(?:unrealbuildtool|ubt|unrealeditor|unrealeditor-cmd|runuat|uat|unrealpak|build\.sh|build\.bat)\b/,
};

const REMOTE_PROGRAM_RE = /^(?:curl|wget|fetch|http|ssh|scp|rsync|nc|ncat|telnet|ftp|sftp|dig|nslookup|host|ping|web_search|read_web_page|git\s+(?:clone|fetch|pull|push|ls-remote|submodule\s+update))\b/;
/** Reach the network unless told to stay offline. */
const DOWNLOADS_RE =
  /^(?:npm\s+(?:i|install|ci|add|update|up|upgrade|audit|outdated|publish|search|view|info|ping)|npx|pnpm\s+(?:i|install|add|up|update|dlx|audit|publish)|yarn\s+(?:add|install|up|upgrade|dlx|npm)|uv\s+(?:pip\s+install|add|sync)|cargo\s+(?:install|add|update|fetch|publish)|go\s+(?:get|install)|dotnet\s+(?:restore|add\s+package)|gem\s+install|composer\s+(?:install|require|update)|apt(?:-get)?\s+(?:update|install)|brew\s+(?:install|update|upgrade)|(?:deno|bun)\s+(?:add|i|install))\b/;
const PIP_DOWNLOADS_RE = /^pip3?\s+(?:install|download|search)\b/;
const NETWORK_CALL_RE =
  /\b(?:fetch\s*\(|got\s*\(|https?\.request|https?\.get|http\.client|node:https?|node:net|node:dns|urllib\.request|requests\.(?:get|post|put|delete|head|request)|aiohttp|httpx|axios|undici|xmlhttprequest|websocket|socket\.)\b/;

export function matchesCommandKind(normSubCmd: string, kind: string): boolean {
  if (kind === "scripts") return true;
  if (kind !== "network") return KIND_RES[kind]?.test(normSubCmd) === true;
  const offline = normSubCmd.startsWith("npx") ? /\s--(?:no-install|offline)\b/ : /\s--offline\b/;
  return (
    REMOTE_PROGRAM_RE.test(normSubCmd) ||
    (DOWNLOADS_RE.test(normSubCmd) && !offline.test(normSubCmd)) ||
    (PIP_DOWNLOADS_RE.test(normSubCmd) && !/\s--no-index\b/.test(normSubCmd)) ||
    NETWORK_CALL_RE.test(normSubCmd) ||
    isNetworkInvokingScriptCommand(normSubCmd)
  );
}

function commandMutatesForbiddenPath(
  subCmd: string,
  forbiddenPaths: readonly string[],
  workspaceRoot?: string,
): string | null {
  if (forbiddenPaths.length === 0) return null;
  const normSub = normalizeCommandToken(subCmd);
  const implicitMutated = implicitPathsMutatedByPackageManager(normSub);
  for (const mutated of implicitMutated) {
    const hit = pathMatchesForbidden(mutated, forbiddenPaths, workspaceRoot);
    if (hit) return hit;
  }
  const lower = subCmd.toLowerCase();
  const isMutatingShellOp =
    /(?:>>?\|?|2>>?|\btee\b|\brm\b|\bunlink\b|\brmdir\b|\bmv\b|\bcp\b|\bln\b|\bdd\b|\binstall\b|\bpatch\b|\brsync\b|\bscp\b|\btar\b|\bunzip\b|\btruncate\b|\bsed\s+-i|\bperl\s+-i|\btouch\b|\bchmod\b|\bchown\b|\bgit\s+(?:checkout|restore|clean|reset|rm|mv|apply)\b|\bwritefilesync\b|\bwritefile\b|\bappendfilesync\b|\bappendfile\b|\bcopyfilesync\b|\bcopyfile\b|\bcpsync\b|\bcreatewritestream\b|\bsymlinksync\b|\bsymlink\b|\blinksync\b|\btruncatesync\b|\bmkdirsync\b|\bunlinksync\b|\brmsync\b|\brenamesync\b|\bwrite_file\b|\bedit_file\b|\bdelete_file\b|\bwrite_text\b|\bwrite_bytes\b|\bfwrite\b|\bfput\b|\bshutil\.(?:copy|move|rmtree)\b|\bos\.(?:remove|unlink|rename|replace|truncate|symlink)\b|\bset-content\b|\bout-file\b|\badd-content\b|\bremove-item\b|\bopen\([^)]*['"][wa+]['"])/i.test(lower);
  if (!isMutatingShellOp) return null;

  return (
    forbiddenPaths.find((forbidden) => {
      const f = plainPath(forbidden);
      const names = [f, workspaceRoot ? normalizePathForMatch(f, workspaceRoot).base : ""].filter(Boolean).map(escapeRegExp);
      return names.length > 0 && new RegExp(`(?:^|[\\s"'=\`/\\\\])(?:${names.join("|")})(?=$|[\\s"'\\),;:|&>/\\\\])`).test(lower);
    }) ?? null
  );
}

const globTokenToRegex = (glob: string): RegExp =>
  new RegExp(`^${escapeRegExp(plainPath(glob)).replaceAll("\\*", ".*").replaceAll("\\?", "[^/]")}$`, "i");

/** What a build, a test run or an installation makes, and makes again. */
const GENERATED_RE = /(?:^|\/)(?:dist|build|out|node_modules|logs?|coverage|te?mp|\.?cache|target)(?:\/|$)|\.(?:log|te?mp)$/i;
const DOCUMENT_RE = /(?:^|\/)docs?(?:\/|$)|\.(?:mdx?|txt|csv|svg|png|jpe?g)$/i;
/** Surely no code, so "do not change any code" does not speak of it. */
export const isNoCode = (path: string): boolean => GENERATED_RE.test(path) || DOCUMENT_RE.test(path);

/** Whether a ban on all changes leaves this path out: the goal names it as an exception or wants it changed itself, or bans changes to code and this is only build output or a log to delete. */
export function isLeftOutOfBan(path: string, act: "write" | "delete", constraints: MissionNegativeConstraints, workspaceRoot?: string): boolean {
  const named = (act === "write" ? constraints.allowedWritePaths : constraints.allowedDeletePaths) ?? [];
  return pathMatchesForbidden(path, named, workspaceRoot) !== null || (act === "delete" && constraints.onlyCode === true && GENERATED_RE.test(normalizePathForMatch(path, workspaceRoot).rel));
}

const DELETES_RE = /^(?:rm|rmdir|unlink|shred)\b/;

/** The first file a command changes against a ban on all changes; null when its words do not name every file it changes. */
function writeAgainstBan(command: string, constraints: MissionNegativeConstraints, workspaceRoot?: string): string | undefined | null {
  const plan = analyzeCommandSnapshotTargets(command);
  if (!plan.determinable) return null;
  const said = normalizeCommandToken(command);
  const acts = DELETES_RE.test(said) ? (["delete"] as const) : said.startsWith("mkdir ") ? (["write", "delete"] as const) : (["write"] as const);
  return plan.candidates.find(({ path }) => !acts.some((act) => isLeftOutOfBan(path, act, constraints, workspaceRoot)))?.path;
}

/** Whether a ban on commands leaves this one out by name. More behind the name may only be plain arguments. */
function isAllowedCommand(sub: string, { allowedCommands = [] }: MissionNegativeConstraints): boolean {
  const said = normalizeCommandToken(sub);
  return allowedCommands.some((name) => said === name || (said.startsWith(`${name} `) && /^[\w\s./:=-]*$/.test(said.slice(name.length))));
}

/** Commands that say by themselves what they do; a script, a shell or a make target may do anything. */
const SAYS_WHAT_IT_DOES_RE = /^(?:git|(?:npm|pnpm|yarn|bun)\s+(?!run\b|exec\b|x\b|dlx\b|tst\b|test)|(?:npm|pnpm|yarn|bun)\s+run\s+(?:build|lint|typecheck|test)\b)/;

/**
 * The rules that a command may break without anybody seeing it: what a script does shows only when
 * it runs. Empty for a command that only reads, and for one that changes only what the goal itself
 * wants changed.
 */
export function rulesOpenForCommand(command: string, constraints: MissionNegativeConstraints): readonly string[] {
  const { forbidAllWrites, forbidAllDeletes, forbidNetwork, forbiddenCommandKinds, rawClauses } = constraints;
  const onFiles = forbidAllWrites || forbidAllDeletes;
  if (!(onFiles || forbidNetwork || forbiddenCommandKinds.length > 0) || isReadOnlyCommand(command)) return [];
  const isOpen = (sub: string): boolean => {
    if (isReadOnlyCommand(sub) || (!onFiles && !forbidNetwork && isAllowedCommand(sub, constraints))) return false;
    const written = writeAgainstBan(sub, constraints);
    if (written !== null) return onFiles && written !== undefined;
    return onFiles || forbidNetwork || !SAYS_WHAT_IT_DOES_RE.test(normalizeCommandToken(sub));
  };
  return splitShellSubCommands(command).some(isOpen) ? rawClauses : [];
}

function commandWideDeleteThreatensForbidden(
  subCmd: string,
  forbiddenPaths: readonly string[],
  constraints: MissionNegativeConstraints,
): string | null {
  const hasAnyProtection = constraints.forbidAllDeletes || constraints.forbidAllWrites || forbiddenPaths.length > 0;
  if (!hasAnyProtection) return null;
  const norm = normalizeCommandToken(subCmd);
  if (
    /^git\s+(?:-c\s+\S+\s+)*(?:clean\b.*-[a-z]*[fdx]|reset\s+--hard|checkout\s+--\s+\.|restore\s+(?:--[^\s]+\s+)*\.)/.test(
      norm,
    ) ||
    /\bfind\b.*(?:-delete\b|-exec(?:dir)?\s+(?:rm|unlink|shred)\b)/.test(norm) ||
    /\b(?:shutil\.rmtree|rmsync)\s*\(\s*['"](?:\.|\.\/|\*)['"]/.test(norm)
  ) {
    return "wide workspace delete/reset";
  }
  const rmMatch = /^(?:rm|unlink|rmdir|del|erase|rd|remove-item|shred|trash(?:-put)?|(?:npx\s+(?:-\S+\s+)*)?rimraf|git\s+rm(?!.*\s--cached\b))\s+(.+)$/i.exec(norm);
  if (!rmMatch?.[1]) return null;
  const rawTokens = wordsIn(rmMatch[1])
    .map((t) => stripWrappingQuotes(t).trim())
    .filter((t) => t.length > 0 && t !== "--" && !t.startsWith("-") && !/^\/[sqf]$/i.test(t));
  // "Do not delete files" names no file, so it holds for each one but those the goal wants gone.
  const unwanted = constraints.forbidAllDeletes ? rawTokens.find((tok) => !isLeftOutOfBan(tok, "delete", constraints)) : undefined;
  if (unwanted !== undefined) return `deleting "${unwanted}"`;
  const wide = rawTokens.find((tok) => /^(?:\.{1,2}(?:\/\*?)?|\/\*?|\*)$/.test(tok));
  if (wide !== undefined) return `wide delete target "${wide}"`;
  for (const token of rawTokens) {
    const tok = plainPath(token);
    const glob = /[*?]/.test(tok) ? globTokenToRegex(tok) : null;
    for (const forbidden of forbiddenPaths) {
      const f = plainPath(forbidden);
      // Deleting a parent folder of a protected path (e.g. `rm -rf src` when `src/app.ts` is protected).
      if (f && (pathMatchesForbidden(tok, [f]) !== null || f.startsWith(`${tok}/`) || glob?.test(f) || (!tok.includes("/") && glob?.test(basename(f))))) return forbidden;
    }
  }
  return null;
}

/** Hard fail-closed check before executing any shell/CLI command. */
export function checkCommandAgainstConstraints(
  command: string,
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): ConstraintCheckResult {
  const trimmed = command.trim();
  const allowed: ConstraintCheckResult = { allowed: true, code: null, reason: null };
  if (!trimmed) return allowed;
  const refused = (why: string): ConstraintCheckResult => ({ allowed: false, code: "PROHIBITED_BY_MISSION_CONSTRAINT", reason: `Refused command "${trimmed}": ${why}.` });
  const said = constraints.rawClauses.join("; ");

  const subs = splitShellSubCommands(trimmed);
  if (constraints.readOnly || (constraints.forbidAllCommands && !subs.every((sub) => isAllowedCommand(sub, constraints)))) return refused(`mission goal prohibits running scripts/commands (${said || "read-only"})`);

  const forbiddenPaths = [...constraints.forbiddenWritePaths, ...constraints.forbiddenDeletePaths];
  for (const sub of subs) {
    const normSub = normalizeCommandToken(sub);
    for (const forbiddenCmd of constraints.forbiddenCommands) {
      const normForb = normalizeCommandToken(forbiddenCmd);
      if (
        normForb &&
        (normSub === normForb || normSub.startsWith(`${normForb} `) || (normForb === "npm test" && /^(?:npm\s+t|npm\s+run\s+test(?::[a-z0-9_-]+)?)\b/.test(normSub)))
      ) {
        return refused(`matches prohibited command "${forbiddenCmd}" in mission constraints`);
      }
    }
    if (constraints.forbidNetwork && matchesCommandKind(normSub, "network")) return refused(`mission goal prohibits network access (${said || "offline/no-network"})`);
    const kind = isAllowedCommand(sub, constraints) ? undefined : constraints.forbiddenCommandKinds.find((k) => matchesCommandKind(normSub, k));
    if (kind !== undefined) return refused(`matches prohibited command category "${kind}" in mission constraints`);
    const wideDeleteHit = commandWideDeleteThreatensForbidden(sub, forbiddenPaths, constraints);
    if (wideDeleteHit) return refused(`${wideDeleteHit} threatens prohibited path(s) in mission constraints`);
    const written = constraints.forbidAllWrites && !/^mkdir\b/.test(normSub) ? writeAgainstBan(sub, constraints, workspaceRoot) : null;
    if (written) return refused(`it changes "${written}", and the mission goal prohibits file modifications (${said})`);
    const mutatedPath = commandMutatesForbiddenPath(sub, forbiddenPaths, workspaceRoot);
    if (mutatedPath) return refused(`appears to mutate prohibited path "${mutatedPath}" in mission constraints`);
  }
  return allowed;
}
