/**
 * The words of a shell command line and which of them name the program to run, read the
 * way bash reads them: quotes and escapes, `$'...'`, variables, command and process
 * substitution (whose commands are read too), arithmetic, wildcards and braces, here
 * documents, comments, and the shell's own words (`if`, `for`, `case`, `[[`, functions).
 *
 * It does not run or expand anything. A word is "dynamic" when the shell only knows what it
 * is as the line runs (a variable, a substitution, a wildcard, braces, `~name`); its text is
 * then the text as written. What is not understood sets `unmodelled`, and the caller treats
 * the whole line as unknown.
 */

export interface ShellWord {
  /** The word with quotes and escapes removed; expansions are left as written. */
  text: string;
  /** True when the shell works out the word only as the line runs. */
  dynamic: boolean;
  /** True when any of it was quoted or escaped: then it is never one of the shell's own words. */
  quoted?: boolean;
  /** What a dynamic word is made of, for a caller that can tell what some variables hold. */
  parts?: ShellPart[];
  /** The command lines its substitutions run. */
  scripts?: string[];
}

/** A piece of a word: plain text, or one of the things the shell replaces as the line runs. */
export type ShellPart =
  | { kind: "text"; text: string }
  /**
   * `$NAME`, `${NAME}`, `$1`, `$@`, `$0`; outside quotes its value is split into words again.
   * `${BASH_SOURCE[0]}`, the file a script is in, is `BASH_SOURCE`.
   */
  | { kind: "variable"; name: string; quoted: boolean }
  /** `*`, `?`, `[` or an opening brace the shell acts on. */
  | { kind: "wildcard" | "brace"; text: string }
  /**
   * Anything else only the running shell knows; `script` when it is a command's output, `quoted`
   * when that is not split into words again.
   */
  | { kind: "unknown"; script?: string; quoted?: boolean };

/** A redirection: its operator without the descriptor (`2>&1` has `>&`), and what it names. */
export interface Redirect extends ShellWord {
  op: string;
  /** What a here document hands over, as written. */
  body?: string;
}

/** A `( ... )` or a substitution, and what it stands in: a `cd` inside it ends with it. */
export interface Subshell {
  outer: Subshell | null;
}

export interface SimpleCommand {
  /** `NAME=value` words in front of the command. */
  assignments: ShellWord[];
  /** The program to run, then its arguments. Empty for assignments or redirections only. */
  words: ShellWord[];
  /** Where its redirections point. */
  redirects: Redirect[];
  /** The operator between it and the command before it (`&&`, `;`, `|` ...); "" for the first. */
  after: string;
  /** The innermost subshell it runs in; null for the shell reading the line. */
  subshell: Subshell | null;
  /**
   * True when more than that operator decides whether it runs: `then`, `do`, a `case`, a group
   * behind `&&` or `||`, a function's body, a substitution.
   */
  conditional: boolean;
}

export interface ShellScan {
  /** Every simple command, nested ones (substitutions, subshells) included. */
  commands: SimpleCommand[];
  /** Every word in the line, including those that are not part of a command (`for` lists). */
  words: ShellWord[];
  /** True when something in the line was not understood. */
  unmodelled: boolean;
  /** `< <(...)`: a command is fed with what another prints. */
  fed?: boolean;
}

/** Where a redirection's text comes from when it is a here document. */
export interface HereDocument {
  body: string;
  /** False while its body has not come: the line ends before it. */
  read: boolean;
  /** The command lines the substitutions in its body run. */
  scripts: string[];
}

export type LineToken =
  | { kind: "word"; word: ShellWord }
  | { kind: "op"; op: string }
  | { kind: "redirect"; op: string; document?: HereDocument };

const MAX_DEPTH = 8;
/** How often `((` may turn out not to be arithmetic: each time all that follows is read. */
const MAX_GUESSES = 32;

/** Reserved words that may stand before a command and leave the next word in command position. */
const PREFIX_WORDS = new Set([
  "if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "fi", "done",
]); // prettier-ignore

/** Of those, the ones whose command runs or not by what came before. */
const BRANCH_WORDS = new Set(["then", "else", "elif", "do"]);

export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/s;

/** A word as it is read, piece by piece. */
class WordBuilder {
  text = "";
  dynamic = false;
  private readonly parts: ShellPart[] = [];

  plain(text: string): void {
    this.text += text;
    const last = this.parts.at(-1);
    if (last?.kind === "text") last.text += text;
    else if (text !== "") this.parts.push({ kind: "text", text });
  }

  /** Something the shell replaces as the line runs, with its text as written. */
  acted(text: string, part: ShellPart): void {
    this.text += text;
    this.dynamic = true;
    this.parts.push(part);
  }

  add(word: ShellWord): void {
    if (!word.dynamic) {
      this.plain(word.text);
      return;
    }
    this.text += word.text;
    this.dynamic = true;
    this.parts.push(...(word.parts ?? []));
  }

  done(): ShellWord {
    return { text: this.text, dynamic: this.dynamic, parts: this.parts };
  }
}

class Scanner {
  private pos = 0;
  readonly tokens: LineToken[] = [];
  /** The command lines run by the substitutions of the word being read. */
  private scripts: string[] = [];
  private readonly heredocs: {
    delimiter: string;
    quoted: boolean;
    stripTabs: boolean;
    document: HereDocument;
  }[] = [];
  /** The last `balanced` took a `<<` for an arithmetic shift. */
  private shiftInGuess = false;
  /** Up to where a word was looked through for its last `]`, and where that is. */
  private wordRead = 0;
  private lastBracket = -1;
  /** How often what began like arithmetic was none. */
  private notArithmetic = 0;
  /** Up to where braces were paired, and which of them the shell expands. */
  private bracesRead = 0;
  private readonly expandingBraces = new Set<number>();

  private readonly src: string;
  private readonly out: ShellScan;
  private readonly depth: number;
  private readonly windows: boolean;

  constructor(src: string, out: ShellScan, depth: number, windows: boolean) {
    this.src = src;
    this.out = out;
    this.depth = depth;
    this.windows = windows;
  }

  run(): void {
    if (this.depth > MAX_DEPTH) {
      this.out.unmodelled = true;
      return;
    }
    this.tokenize();
    this.parse();
  }

  /** Reads `text` as a command line of its own (a substitution's), into the same result. */
  private nested(text: string): void {
    this.scripts.push(text);
    new Scanner(text, this.out, this.depth + 1, this.windows).run();
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  // ---------- tokens ----------

  tokenize(): void {
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (char === " " || char === "\t" || char === "\r") {
        this.pos += 1;
      } else if (char === "\\" && this.peek(1) === "\n" && !this.windows) {
        this.pos += 2;
      } else if (char === "\n") {
        this.pos += 1;
        this.tokens.push({ kind: "op", op: "\n" });
        this.readHeredocBodies();
      } else if (char === "#") {
        while (this.pos < this.src.length && this.peek() !== "\n") this.pos += 1;
      } else if (this.readRedirect()) {
        // done
      } else if ((char === "<" || char === ">") && this.peek(1) === "(") {
        // Process substitution: a word whose commands run.
        this.pos += 1;
        const inner = this.balanced("(", ")");
        this.nested(inner);
        this.pushWord({
          text: `${char}(${inner})`,
          dynamic: true,
          parts: [{ kind: "unknown", script: inner }],
        });
      } else if (char === "(" && this.peek(1) === "(" && this.arithmeticCommand()) {
        // `(( ... ))` only computes; its substitutions were read.
      } else if (";&|()".includes(char)) {
        this.tokens.push({ kind: "op", op: this.readOperator() });
      } else {
        this.pushWord(this.readWord());
      }
    }
    if (this.heredocs.length > 0) this.readHeredocBodies();
  }

  private pushWord(word: ShellWord): void {
    if (this.scripts.length > 0) word.scripts = this.scripts.splice(0);
    this.tokens.push({ kind: "word", word });
    this.out.words.push(word);
  }

  private readOperator(): string {
    for (const op of [";;&", ";;", ";&", "&&", "||", "|&", ";", "&", "|", "(", ")"]) {
      if (this.src.startsWith(op, this.pos)) {
        this.pos += op.length;
        return op;
      }
    }
    this.pos += 1;
    return this.src[this.pos - 1] ?? "";
  }

  /** A redirection at the current position (with its descriptor), and the word it points to. */
  private readRedirect(): boolean {
    const match =
      /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<<|<<-|<<|<>|<&|>&|>>|>\||&>>|&>|<|>)/.exec(
        this.src.slice(this.pos, this.pos + 64),
      );
    if (!match) return false;
    const op = match[0];
    const bare = op.replace(/^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*\})/, "");
    // `<(` and `>(` are process substitutions, not redirections.
    if ((bare === "<" || bare === ">") && this.src[this.pos + op.length] === "(") {
      if (bare === op) return false;
    }
    // A number that is not right before `<` or `>` is an ordinary word.
    this.pos += op.length;
    const heredoc = bare === "<<" || bare === "<<-";
    const document: HereDocument = { body: "", read: false, scripts: [] };
    this.tokens.push({ kind: "redirect", op: bare, ...(heredoc ? { document } : {}) });
    while (this.peek() === " " || this.peek() === "\t") this.pos += 1;
    if (/[<>]/.test(this.peek()) && this.peek(1) === "(") {
      this.out.fed = true;
      return true;
    }
    if (this.pos >= this.src.length || "\n;&|()<>".includes(this.peek())) {
      this.out.unmodelled = true;
      return true;
    }
    const start = this.pos;
    const target = this.readWord();
    this.pushWord(target);
    if (heredoc) {
      const raw = this.src.slice(start, this.pos);
      this.heredocs.push({
        delimiter: target.text,
        quoted: /["'\\]/.test(raw),
        stripTabs: bare === "<<-",
        document,
      });
    }
    return true;
  }

  /** The bodies of the here documents begun on the line just ended. */
  private readHeredocBodies(): void {
    for (const doc of this.heredocs.splice(0)) {
      const lines: string[] = [];
      let closed = false;
      while (this.pos < this.src.length) {
        const end = this.src.indexOf("\n", this.pos);
        const line = this.src.slice(this.pos, end === -1 ? this.src.length : end);
        this.pos = end === -1 ? this.src.length : end + 1;
        if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) {
          closed = true;
          break;
        }
        lines.push(line);
      }
      if (!closed && this.pos >= this.src.length && lines.length === 0) return;
      doc.document.body = lines.join("\n");
      doc.document.read = true;
      if (!doc.quoted) this.expansionsIn(doc.document.body);
      doc.document.scripts = this.scripts.splice(0);
    }
  }

  /**
   * The text between an opening bracket at the current position and its partner, with the
   * position moved past the partner. Quotes and nested brackets are skipped over; `'` is no
   * quote where `apostrophes` says so.
   */
  private balanced(open: string, close: string, apostrophes = false): string {
    const start = this.pos + 1;
    let depth = 0;
    let i = this.pos;
    const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
    // `$((` / `((` may be arithmetic, where `<<` is a shift and `#` a base: only a command
    // substitution has here documents and comments.
    const arithmetic = open === "(" && this.src[this.pos + 1] === "(";
    /** Whether there was a `((` on the way, and up to where it was looked for. */
    let hasDouble = false;
    let looked = start;
    this.shiftInGuess = false;
    while (i < this.src.length) {
      const char = this.src[i] ?? "";
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (
        char === "#" &&
        open === "(" &&
        !arithmetic &&
        (i === start || /[\s;&|()]/.test(this.src[i - 1] ?? ""))
      ) {
        // A comment runs to the end of its line, brackets and `<<` in it included.
        const end = this.src.indexOf("\n", i);
        i = end === -1 ? this.src.length : end;
        continue;
      }
      if (char === "\n" && heredocs.length > 0) {
        i = this.skipHeredocBodies(i + 1, heredocs.splice(0));
        continue;
      }
      if (open === "(" && this.src.startsWith("<<", i) && this.src[i + 2] !== "<") {
        if (arithmetic) {
          // A shift, if this is arithmetic; whether it is shows only at the end.
          this.shiftInGuess = true;
          i += 2;
          continue;
        }
        hasDouble ||= this.src.slice(looked, i).includes("((");
        looked = Math.max(start, i - 1);
        if (hasDouble) {
          // Arithmetic inside the substitution: `<<` there is a shift, here a here document.
          // Telling which needs a full parse; the line is not understood.
          this.out.unmodelled = true;
          i += 2;
          continue;
        }
        const doc = /^<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|()<>])+)/.exec(
          this.src.slice(i, i + 4096),
        );
        if (doc?.[2]) {
          heredocs.push({ delimiter: doc[2].replace(/["'\\]/g, ""), stripTabs: doc[1] === "-" });
          i += doc[0].length;
          continue;
        }
      }
      if (char === "'" && !apostrophes) {
        const end = this.src.indexOf("'", i + 1);
        if (end === -1) break;
        i = end + 1;
        continue;
      }
      if (char === '"') {
        i += 1;
        while (i < this.src.length && this.src[i] !== '"') i += this.src[i] === "\\" ? 2 : 1;
        i += 1;
        continue;
      }
      if (char === "`") {
        i += 1;
        while (i < this.src.length && this.src[i] !== "`") i += this.src[i] === "\\" ? 2 : 1;
        i += 1;
        continue;
      }
      if (char === open) depth += 1;
      else if (char === close) {
        depth -= 1;
        if (depth === 0) {
          this.pos = i + 1;
          return this.src.slice(start, i);
        }
      }
      i += 1;
    }
    this.out.unmodelled = true;
    this.pos = this.src.length;
    return this.src.slice(start);
  }

  /** The index just past the bodies of `docs`, whose lines start at `from`. */
  private skipHeredocBodies(
    from: number,
    docs: readonly { delimiter: string; stripTabs: boolean }[],
  ): number {
    let i = from;
    for (const doc of docs) {
      while (i < this.src.length) {
        const end = this.src.indexOf("\n", i);
        const line = this.src.slice(i, end === -1 ? this.src.length : end);
        i = end === -1 ? this.src.length : end + 1;
        if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
      }
    }
    return i;
  }

  /** `(( ... ))` as a command of its own. False (nothing read) when it is two subshells. */
  private arithmeticCommand(): boolean {
    if (this.notArithmetic > MAX_GUESSES) {
      this.out.unmodelled = true;
      return false;
    }
    const saved = this.pos;
    const unmodelled = this.out.unmodelled;
    const inner = this.balanced("(", ")");
    if (inner.startsWith("(") && inner.endsWith(")") && this.src[this.pos - 2] === ")") {
      this.expansionsIn(inner.slice(1, -1));
      return true;
    }
    this.pos = saved;
    this.out.unmodelled = unmodelled;
    this.notArithmetic += 1;
    return false;
  }

  // ---------- words ----------

  /** Whether a `]` comes after the current position, before anything that ends the word. */
  private bracketCloses(): boolean {
    if (this.pos >= this.wordRead) {
      const rest = this.src.slice(this.pos);
      const length = rest.search(/[\s;&|()<>]/);
      this.wordRead = length === -1 ? this.src.length : this.pos + length;
      this.lastBracket = this.pos + rest.slice(0, this.wordRead - this.pos).lastIndexOf("]");
    }
    return this.lastBracket > this.pos;
  }

  private readWord(): ShellWord {
    const start = this.pos;
    const word = new WordBuilder();
    const atStart = (): boolean => word.text === "";
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (" \t\r\n;&|()<>".includes(char)) {
        // `<(` inside a word is still a process substitution.
        if ((char === "<" || char === ">") && this.peek(1) === "(" && !atStart()) {
          this.pos += 1;
          const inner = this.balanced("(", ")");
          this.nested(inner);
          word.acted(`${char}(${inner})`, { kind: "unknown", script: inner });
          continue;
        }
        break;
      }
      if (char === "\\") {
        const next = this.peek(1);
        if (this.windows && next !== " " && next !== "\t") {
          word.plain("\\");
          this.pos += 1;
        } else if (next === "\n") {
          this.pos += 2;
        } else if (next === "") {
          this.out.unmodelled = true;
          this.pos += 1;
        } else {
          word.plain(next);
          this.pos += 2;
        }
      } else if (char === "'" && !this.windows) {
        // cmd.exe quotes nothing with `'`: there it is an ordinary character.
        const end = this.src.indexOf("'", this.pos + 1);
        if (end === -1) {
          this.out.unmodelled = true;
          word.plain(this.src.slice(this.pos + 1));
          this.pos = this.src.length;
        } else {
          word.plain(this.src.slice(this.pos + 1, end));
          this.pos = end + 1;
        }
      } else if (char === '"') {
        this.pos += 1;
        word.add(this.readDoubleQuoted());
      } else if (char === "$") {
        word.add(this.readDollar(false));
      } else if (char === "`") {
        word.add(this.readBackticks(false));
      } else if (char === "*" || char === "?") {
        word.acted(char, { kind: "wildcard", text: char });
        this.pos += 1;
      } else if (char === "[") {
        // A wildcard only with a closing bracket later in the word.
        if (this.bracketCloses()) word.acted(char, { kind: "wildcard", text: char });
        else word.plain(char);
        this.pos += 1;
      } else if (char === "{") {
        if (this.braceExpands()) word.acted(char, { kind: "brace", text: char });
        else word.plain(char);
        this.pos += 1;
      } else if (char === "~" && atStart()) {
        const next = this.peek(1);
        const ends = (text: string): boolean => text === "" || "/ \t\r\n;&|()<>".includes(text);
        if ((next === "-" || next === "+") && ends(this.peek(2))) {
          // The folder the shell was in before, and the one it is in.
          const name = next === "-" ? "OLDPWD" : "PWD";
          word.acted(char + next, { kind: "variable", name, quoted: true });
          this.pos += 2;
          continue;
        }
        if (!ends(next)) {
          // `~name`, `~2`: someone else's home folder, or one from the stack of `pushd`.
          const name = /^~[^/\s;&|()<>"'`$\\]*/.exec(this.src.slice(this.pos, this.pos + 256))?.[0];
          word.acted(name ?? char, { kind: "unknown" });
          this.pos += name?.length ?? 1;
          continue;
        }
        word.plain(char);
        this.pos += 1;
      } else if (this.windows && (char === "%" || char === "!")) {
        // `%NAME%` and `!NAME!` are replaced as the line runs: what the word is, is not known.
        word.dynamic = true;
        word.plain(char);
        this.pos += 1;
      } else if (this.windows && char === "^") {
        // cmd.exe's escape: the next character stands for itself.
        word.plain(this.peek(1));
        this.pos += 2;
      } else {
        word.plain(char);
        this.pos += 1;
      }
    }
    return { ...word.done(), quoted: /["'\\]/.test(this.src.slice(start, this.pos)) };
  }

  /** Whether the `{` at the current position starts a list or range: `{a,"b c"}`, `{1..3}`. */
  private braceExpands(): boolean {
    if (this.pos >= this.bracesRead) this.readBraces();
    return this.expandingBraces.has(this.pos);
  }

  /** Pairs the braces from here to the end of the word, all at once: each is asked about. */
  private readBraces(): void {
    this.expandingBraces.clear();
    const open: { at: number; several: boolean }[] = [];
    let quote = "";
    let at = this.pos;
    for (; at < this.src.length; at += 1) {
      const char = this.src[at] ?? "";
      const innermost = open.at(-1);
      if (quote !== "") {
        // A substitution may have blanks in it, and the list goes on after it.
        if (char === quote) quote = "";
        else if (char === "\\" && quote === '"') at += 1;
      } else if (char === "\\") at += 1;
      else if (char === '"' || char === "'" || char === "`") quote = char;
      else if (char === "$" && this.src[at + 1] === "(") quote = ")";
      else if (" \t\r\n;&|()<>".includes(char)) break;
      else if (char === "{") open.push({ at, several: false });
      else if (char === "}") {
        if (innermost?.several) this.expandingBraces.add(innermost.at);
        open.pop();
      } else if (innermost && (char === "," || (char === "." && this.src[at + 1] === "."))) {
        innermost.several = true;
      }
    }
    this.bracesRead = at;
  }

  private readDoubleQuoted(): ShellWord {
    const word = new WordBuilder();
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (char === '"') {
        this.pos += 1;
        return word.done();
      }
      if (char === "\\" && !this.windows) {
        const next = this.peek(1);
        if (next === "\n") this.pos += 2;
        else if ('$`"\\'.includes(next) && next !== "") {
          word.plain(next);
          this.pos += 2;
        } else {
          word.plain("\\");
          this.pos += 1;
        }
      } else if (char === "$") {
        word.add(this.readDollar(true));
      } else if (char === "`") {
        word.add(this.readBackticks(true));
      } else {
        // cmd.exe replaces `%NAME%` and `!NAME!` inside double quotes as well.
        if (this.windows && (char === "%" || char === "!")) word.dynamic = true;
        word.plain(char);
        this.pos += 1;
      }
    }
    this.out.unmodelled = true;
    return word.done();
  }

  /** What starts with `$` at the current position. */
  private readDollar(quoted: boolean): ShellWord {
    const next = this.peek(1);
    if (next === "(") {
      this.pos += 1;
      const start = this.pos;
      const inner = this.balanced("(", ")");
      const arithmetic =
        inner.startsWith("(") && inner.endsWith(")") && this.src[this.pos - 2] === ")";
      if (arithmetic) {
        this.expansionsIn(inner.slice(1, -1));
      } else {
        if (this.shiftInGuess) this.out.unmodelled = true;
        this.nested(inner);
      }
      return {
        text: `$${this.src.slice(start, this.pos)}`,
        dynamic: true,
        parts: [{ kind: "unknown", ...(arithmetic ? {} : { script: inner, quoted }) }],
      };
    }
    if (next === "{") {
      this.pos += 1;
      // Between double quotes `'` is one of its own, except in a pattern (`"${x%'}'*}"`).
      const isPattern = /^\{!?[\w@*]+(?:\[[^\]]*\])?[#%/]/.test(
        this.src.slice(this.pos, this.pos + 256),
      );
      const inner = this.balanced("{", "}", quoted && !isPattern);
      this.expansionsIn(inner);
      const name = inner === "BASH_SOURCE[0]" ? "BASH_SOURCE" : inner;
      return {
        text: `\${${inner}}`,
        dynamic: true,
        parts: [
          /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*])$/.test(name)
            ? { kind: "variable", name, quoted }
            : { kind: "unknown" },
        ],
      };
    }
    if (next === "'" && !this.windows) {
      this.pos += 1;
      return { text: this.readAnsiC(), dynamic: false };
    }
    if (next === '"' && !this.windows) {
      this.pos += 2;
      return this.readDoubleQuoted();
    }
    const name = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(this.src.slice(this.pos + 1));
    if (name) {
      this.pos += 1 + name[0].length;
      return {
        text: `$${name[0]}`,
        dynamic: true,
        parts: [
          /^[A-Za-z_0-9@*]/.test(name[0])
            ? { kind: "variable", name: name[0], quoted }
            : { kind: "unknown" },
        ],
      };
    }
    this.pos += 1;
    return { text: "$", dynamic: false };
  }

  /** Bash's `$'...'`, as it reads it (`$'as\x74ra'` is `astra`). */
  private readAnsiC(): string {
    const named: Record<string, string> = {
      a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
    }; // prettier-ignore
    let text = "";
    this.pos += 1; // the opening quote
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (char === "'") {
        this.pos += 1;
        return text;
      }
      if (char !== "\\") {
        text += char;
        this.pos += 1;
        continue;
      }
      const rest = this.src.slice(this.pos + 1);
      const escape =
        /^(?:x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c.|.)/s.exec(rest);
      const code = escape?.[0] ?? "";
      this.pos += 1 + code.length;
      const head = code[0] ?? "";
      if (head === "x" || head === "u" || head === "U") {
        text += String.fromCodePoint(Number.parseInt(code.slice(1), 16) % 0x110000);
      } else if (/^[0-7]/.test(code)) {
        text += String.fromCharCode(Number.parseInt(code, 8) & 0xff);
      } else if (head === "c") {
        text += String.fromCharCode((code.charCodeAt(1) || 0) & 0x1f);
      } else {
        text += named[code] ?? code;
      }
    }
    this.out.unmodelled = true;
    return text;
  }

  /** A `` `...` `` substitution, whose commands are read. Returns its text as written. */
  private readBackticks(quoted: boolean): ShellWord {
    const start = this.pos;
    let inner = "";
    this.pos += 1;
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (char === "`") {
        this.pos += 1;
        this.nested(inner);
        return {
          text: this.src.slice(start, this.pos),
          dynamic: true,
          parts: [{ kind: "unknown", script: inner, quoted }],
        };
      }
      if (char === "\\" && "$`\\".includes(this.peek(1)) && this.peek(1) !== "") {
        inner += this.peek(1);
        this.pos += 2;
      } else {
        inner += char;
        this.pos += 1;
      }
    }
    this.out.unmodelled = true;
    this.nested(inner);
    return {
      text: this.src.slice(start),
      dynamic: true,
      parts: [{ kind: "unknown", script: inner, quoted }],
    };
  }

  /** The substitutions inside text that is not itself a command line (`${...}`, arithmetic, a here document). */
  private expansionsIn(text: string): void {
    if (this.depth + 1 > MAX_DEPTH) {
      this.out.unmodelled = true;
      return;
    }
    const inner = new Scanner(text, this.out, this.depth + 1, this.windows);
    while (inner.pos < text.length) {
      const char = inner.peek();
      if (char === "\\") inner.pos += 2;
      else if (char === "$") inner.readDollar(true);
      else if (char === "`") inner.readBackticks(true);
      else inner.pos += 1;
    }
    this.scripts.push(...inner.scripts);
  }

  // ---------- commands ----------

  private parse(): void {
    let current: SimpleCommand | null = null;
    let commandPosition = true;
    /** The shell word just read in command position, for `time -p`. */
    let previous: string | null = null;
    /** Words that are not commands until this word (or an operator) comes. */
    let skipUntil: "do" | "]]" | "in" | "name" | null = null;
    const cases: { inPattern: boolean }[] = [];
    let after = "";
    /** Something was read since `after`: a line break right behind an operator is no new one. */
    let readSince = false;
    let conditional = this.depth > 0;
    let subshell: Subshell | null = this.depth > 0 ? { outer: null } : null;
    const finish = (): void => {
      if (current) this.out.commands.push(current);
      current = null;
    };
    const command = (): SimpleCommand => {
      current ??= { assignments: [], words: [], redirects: [], after, conditional, subshell };
      return current;
    };
    /** A group opens: behind `&&` or `||` the operators inside it no longer tell. */
    const openGroup = (): void => {
      if (after === "&&" || after === "||") conditional = true;
    };

    for (let i = 0; i < this.tokens.length; i += 1) {
      const token = this.tokens[i];
      if (!token) continue;
      if (token.kind === "op") {
        const caseNow = cases.at(-1);
        // `name ( )` is a function being defined, not a command run.
        if (
          token.op === "(" &&
          current !== null &&
          (current as SimpleCommand).words.length === 1 &&
          (current as SimpleCommand).assignments.length === 0 &&
          this.tokens[i + 1]?.kind === "op" &&
          (this.tokens[i + 1] as { op: string }).op === ")"
        ) {
          current = null;
          i += 1;
          commandPosition = true;
          conditional = true;
          continue;
        }
        finish();
        commandPosition = true;
        if (token.op === "(") {
          openGroup();
          subshell = { outer: subshell };
        } else if (token.op === ")") {
          // The `)` of a `case` pattern opened nothing.
          if (!caseNow?.inPattern) subshell = subshell?.outer ?? null;
          readSince = true;
        } else if (token.op !== "\n" || readSince) {
          after = token.op;
          readSince = false;
        }
        if ((skipUntil === "do" || skipUntil === "]]") && (token.op === ";" || token.op === "\n")) {
          skipUntil = null;
        }
        previous = null;
        if (skipUntil === "name") skipUntil = null;
        if (caseNow) {
          if (token.op === ")" && caseNow.inPattern) caseNow.inPattern = false;
          else if (token.op === ";;" || token.op === ";&" || token.op === ";;&") {
            caseNow.inPattern = true;
          }
        }
        continue;
      }
      if (token.kind === "redirect") {
        const target = this.tokens[i + 1];
        readSince = true;
        if (target?.kind === "word") {
          const body = token.document?.read === true ? { body: token.document.body } : {};
          command().redirects.push({ ...target.word, op: token.op, ...body });
          i += 1;
        }
        continue;
      }
      const { word } = token;
      readSince = true;
      // The shell's own words count only unquoted (a quoted case is a program called case).
      const plain = word.dynamic || word.quoted === true ? null : word.text;
      if (skipUntil !== null) {
        if (skipUntil === "]]" && plain === "]]") skipUntil = null;
        else if (skipUntil === "do" && plain === "do") {
          skipUntil = null;
          commandPosition = true;
        } else if (skipUntil === "in" && plain === "in") {
          skipUntil = null;
          const caseNow = cases.at(-1);
          if (caseNow) caseNow.inPattern = true;
        } else if (skipUntil === "name") skipUntil = null;
        continue;
      }
      const caseNow = cases.at(-1);
      if (caseNow?.inPattern && commandPosition) {
        if (plain === "esac") cases.pop();
        continue;
      }
      if (!commandPosition) {
        command().words.push(word);
        continue;
      }
      if (ASSIGNMENT.test(word.text) && !this.windows) {
        command().assignments.push(word);
        continue;
      }
      // `time -p cmd`: the option belongs to `time`.
      if (plain === "-p" && previous === "time") continue;
      if (plain !== null && PREFIX_WORDS.has(plain)) {
        previous = plain;
        if (BRANCH_WORDS.has(plain)) conditional = true;
        else if (plain === "{") openGroup();
        continue;
      }
      // `coproc NAME { ... }` or `coproc cmd`: which word is the program is not modelled.
      if (plain === "coproc") {
        this.out.unmodelled = true;
        continue;
      }
      if (plain === "esac") {
        cases.pop();
        continue;
      }
      if (plain === "for" || plain === "select") {
        skipUntil = "do";
        conditional = true;
        continue;
      }
      if (plain === "case") {
        cases.push({ inPattern: false });
        conditional = true;
        skipUntil = "in";
        continue;
      }
      if (plain === "[[") {
        skipUntil = "]]";
        continue;
      }
      if (plain === "function") {
        skipUntil = "name";
        conditional = true;
        continue;
      }
      command().words.push(word);
      commandPosition = false;
    }
    finish();
  }
}

/** Reads a command line; see the file's comment. `windows` reads it as cmd.exe would its escapes. */
export function scanShell(line: string, windows = process.platform === "win32"): ShellScan {
  const out: ShellScan = { commands: [], words: [], unmodelled: false };
  try {
    new Scanner(line, out, 0, windows).run();
  } catch {
    // Whatever made reading it fail, the line is not understood.
    out.unmodelled = true;
  }
  // Which command reads what of the other is for `parseShell` to say.
  out.unmodelled ||= out.fed === true;
  return out;
}

/**
 * The words and operators of a line in the order they stand, for `parseShell`; `understood` is
 * false when some of it was not. What a word's substitutions run is given with the word
 * (`scripts`), not read into the list.
 */
export function shellTokens(
  line: string,
  windows = process.platform === "win32",
): { tokens: LineToken[]; understood: boolean } {
  const out: ShellScan = { commands: [], words: [], unmodelled: false };
  const scanner = new Scanner(line, out, 0, windows);
  try {
    scanner.tokenize();
  } catch {
    // What was read up to there still counts: a caller looks for what a line may reach.
    out.unmodelled = true;
  }
  return { tokens: scanner.tokens, understood: !out.unmodelled };
}
