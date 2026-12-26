import type {
  NotDetermined,
  ParsedShellCandidates,
  ParsedShellSegment,
  SnapshotTarget,
} from "./types.ts";

export const HARMLESS_REDIRECT_DEVICES = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/stdin",
]);

export const CONTROL_CHAR: NotDetermined = {
  reason: "Target path contains newline or carriage return; cannot deterministically snapshot.",
};

/** The targets of a line, once each, in the order first named. */
export class SnapshotTargets {
  readonly candidates: SnapshotTarget[] = [];
  private readonly seen = new Set<string>();

  /** Adds a target; false, adding nothing, for one holding a line break. */
  add(target: SnapshotTarget): boolean {
    if (!target.path) return true;
    if (/[\r\n]/.test(target.path)) return false;
    const key = JSON.stringify(target);
    // Named again after a link may have come to stand there, it is another place.
    if (target.way !== undefined && target.way !== "itself") this.seen.clear();
    else if (this.seen.has(key)) return true;
    this.seen.add(key);
    this.candidates.push(target);
    return true;
  }
}

/**
 * `hasShellExpansion` as cmd.exe reads a line, where her commands run on Windows: `%NAME%` and
 * `!NAME!` are replaced as the line runs, inside double quotes too, so any `%` or `!` counts;
 * `^` changes what the next character means; `'` quotes nothing and a backslash escapes
 * nothing. `*` and `?` count wherever they are: on Windows the program expands them itself,
 * quoted or not. A `$` or backtick, and brackets or braces outside double quotes, count as
 * well, as they do for a POSIX shell. The line is taken to expand whenever either reading
 * would, so `hasShellExpansion` asks a POSIX reading too: `'"'[ab]'"'` holds a glob outside a
 * POSIX shell's quotes but inside what cmd.exe reads as double quotes.
 */
function hasCmdExpansion(command: string): boolean {
  let quoted = false;
  for (const char of command) {
    if ("%!$`*?".includes(char)) return true;
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === "^" || "[]{}".includes(char)) return true;
  }
  return false;
}

/**
 * True when the shell would build file names or commands at run time: wildcards,
 * variables, command substitution. Quoting is honoured the way the shell honours it,
 * so `find . -name "*.mp4"` (the pattern goes to `find` untouched) is not expansion.
 */
export function hasShellExpansionImpl(
  command: string,
  windows: boolean,
): boolean {
  // On Windows a POSIX reading's expansion counts as well (see `hasCmdExpansion`).
  if (windows && hasCmdExpansion(command)) return true;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i] ?? "";
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\\") {
      i += 1; // the next character is taken literally
      continue;
    }
    if (char === "$" || char === "`") return true; // these expand even inside double quotes
    if (quote === '"') {
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if ("*?[]{}".includes(char)) return true;
  }
  return false;
}

/**
 * Quote- and redirection-aware shell command tokenizer used by both dry-run safety
 * analysis and `run_command` pre-mutation snapshot path discovery.
 */
export function extractShellCommandCandidatesImpl(command: string): ParsedShellCandidates {
  const emptyFail = (): ParsedShellCandidates => ({
    ok: false,
    segments: [],
    argTargets: [],
    redirectTargets: [],
    hasBackgroundAmp: false,
    hasComment: false,
    hasEmptyChain: false,
  });
  if (!command || command.includes("\0")) {
    return emptyFail();
  }
  type Tok =
    | { kind: "word"; value: string }
    | { kind: "sep" }
    | { kind: "redir"; op: string };
  const tokens: Tok[] = [];
  let word = "";
  let inWord = false;
  let hasBackgroundAmp = false;
  let hasComment = false;
  let i = 0;

  const flushWord = (): void => {
    if (inWord) {
      tokens.push({ kind: "word", value: word });
      word = "";
      inWord = false;
    }
  };

  while (i < command.length) {
    const ch = command[i] ?? "";
    if (ch === " " || ch === "\t") {
      flushWord();
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      flushWord();
      tokens.push({ kind: "sep" });
      i += 1;
    } else if (!inWord && ch === "#") {
      hasComment = true;
      break;
    } else if (ch === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return emptyFail();
      word += command.slice(i + 1, close);
      inWord = true;
      i = close + 1;
    } else if (ch === '"') {
      i += 1;
      for (;;) {
        const inner = command[i];
        if (inner === undefined) return emptyFail();
        if (inner === '"') break;
        if (inner === "$" || inner === "`") {
          return emptyFail();
        }
        if (inner === "\\") {
          const esc = command[i + 1];
          if (esc === undefined || esc === "\n") {
            return emptyFail();
          }
          word += '"\\$`'.includes(esc) ? esc : `\\${esc}`;
          i += 2;
        } else {
          word += inner;
          i += 1;
        }
      }
      inWord = true;
      i += 1;
    } else if (ch === "\\") {
      const esc = command[i + 1];
      if (esc === undefined || esc === "\n") {
        return emptyFail();
      }
      word += esc;
      inWord = true;
      i += 2;
    } else if (ch === "$" || ch === "`") {
      return emptyFail();
    } else if (
      (ch === "&" && (command[i + 1] === ">" || command.slice(i, i + 3) === "&>>")) ||
      ch === ">" ||
      ch === "<" ||
      (/^[0-9]$/.test(ch) && !inWord && (command[i + 1] === ">" || command[i + 1] === "<"))
    ) {
      flushWord();
      const rest = command.slice(i);
      if (/^<<</.test(rest) || /^<</.test(rest)) {
        return emptyFail();
      }
      const streamMerge = /^(?:[0-9]?>&[0-9])(?=$|[\s;|&])/.exec(rest);
      if (streamMerge) {
        i += streamMerge[0].length;
        continue;
      }
      const redirOp = /^(?:&>>|&>|[0-9]?>>|[0-9]?>|<>|[0-9]?<)/.exec(rest);
      if (!redirOp) return emptyFail();
      tokens.push({ kind: "redir", op: redirOp[0] });
      i += redirOp[0].length;
    } else if (ch === "|" || ch === "&" || ch === ";") {
      flushWord();
      const two = command.slice(i, i + 2);
      if (ch === "&" && two !== "&&") {
        hasBackgroundAmp = true;
      }
      tokens.push({ kind: "sep" });
      i += two === "||" || two === "&&" ? 2 : 1;
    } else if ("(){}".includes(ch)) {
      return emptyFail();
    } else {
      word += ch;
      inWord = true;
      i += 1;
    }
  }
  flushWord();

  const segments: ParsedShellSegment[] = [];
  const argTargets: string[] = [];
  const redirectTargets: string[] = [];

  let currentWords: string[] = [];
  let currentRedirTargets: string[] = [];
  let currentRedirects: { op: string; target: string }[] = [];
  let pendingRedirOp: string | null = null;
  let hasEmptyChain = false;
  let lastWasSep = false;

  const commitSegment = (): boolean => {
    if (pendingRedirOp !== null) return false;
    if (currentWords.length === 0 && currentRedirects.length === 0) {
      hasEmptyChain = true;
      return true;
    }
    let startIdx = 0;
    while (
      startIdx < currentWords.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(currentWords[startIdx] ?? "")
    ) {
      startIdx += 1;
    }
    const envAssignments = currentWords.slice(0, startIdx);
    const bin = currentWords[startIdx] ?? "";
    const args = currentWords.slice(startIdx + 1);
    for (const arg of args) {
      if (!arg.startsWith("-")) argTargets.push(arg);
    }
    for (const redir of currentRedirTargets) {
      redirectTargets.push(redir);
    }
    if (bin || currentRedirects.length > 0 || envAssignments.length > 0) {
      segments.push({
        bin,
        args,
        redirectTargets: currentRedirTargets,
        envAssignments,
        redirects: currentRedirects,
      });
    }
    currentWords = [];
    currentRedirTargets = [];
    currentRedirects = [];
    return true;
  };

  for (const tok of tokens) {
    if (tok.kind === "sep") {
      if (!commitSegment()) return emptyFail();
      lastWasSep = true;
      continue;
    }
    lastWasSep = false;
    if (tok.kind === "redir") {
      if (pendingRedirOp !== null) return emptyFail();
      pendingRedirOp = tok.op;
      continue;
    }
    if (pendingRedirOp !== null) {
      const op = pendingRedirOp;
      pendingRedirOp = null;
      currentRedirects.push({ op, target: tok.value });
      if (!HARMLESS_REDIRECT_DEVICES.has(tok.value)) {
        currentRedirTargets.push(tok.value);
      }
      continue;
    }
    currentWords.push(tok.value);
  }
  if (lastWasSep && currentWords.length === 0 && currentRedirects.length === 0) {
    hasEmptyChain = true;
  } else if (!commitSegment()) {
    return emptyFail();
  }
  return {
    ok: segments.length > 0,
    segments,
    argTargets,
    redirectTargets,
    hasBackgroundAmp,
    hasComment,
    hasEmptyChain,
  };
}
