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
}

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
}

type Token =
  | { kind: "word"; word: ShellWord }
  | { kind: "op"; op: string }
  | { kind: "redirect"; op: string; body?: string };

const MAX_DEPTH = 8;

/** Reserved words that may stand before a command and leave the next word in command position. */
const PREFIX_WORDS = new Set([
  "if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "fi", "done",
]); // prettier-ignore

/** Of those, the ones whose command runs or not by what came before. */
const BRANCH_WORDS = new Set(["then", "else", "elif", "do"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/s;

class Scanner {
  private pos = 0;
  private readonly tokens: Token[] = [];
  private readonly heredocs: {
    delimiter: string;
    quoted: boolean;
    stripTabs: boolean;
    token: { body?: string };
  }[] = [];
  /** The last `balanced` took a `<<` for an arithmetic shift. */
  private shiftInGuess = false;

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
    new Scanner(text, this.out, this.depth + 1, this.windows).run();
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  // ---------- tokens ----------

  private tokenize(): void {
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
        this.pushWord({ text: `${char}(${inner})`, dynamic: true });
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
    const token: Token = { kind: "redirect", op: bare };
    this.tokens.push(token);
    while (this.peek() === " " || this.peek() === "\t") this.pos += 1;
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
        token,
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
      doc.token.body = lines.join("\n");
      if (!doc.quoted) this.expansionsIn(doc.token.body);
    }
  }

  /**
   * The text between an opening bracket at the current position and its partner, with the
   * position moved past the partner. Quotes and nested brackets are skipped over.
   */
  private balanced(open: string, close: string): string {
    const start = this.pos + 1;
    let depth = 0;
    let i = this.pos;
    const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
    // `$((` / `((` may be arithmetic, where `<<` is a shift and `#` a base: only a command
    // substitution has here documents and comments.
    const arithmetic = open === "(" && this.src[this.pos + 1] === "(";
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
        if (/\(\(/.test(this.src.slice(start, i))) {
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
      if (char === "'" && open !== "{") {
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
    const saved = this.pos;
    const unmodelled = this.out.unmodelled;
    const inner = this.balanced("(", ")");
    if (inner.startsWith("(") && inner.endsWith(")") && this.src[this.pos - 2] === ")") {
      this.expansionsIn(inner.slice(1, -1));
      return true;
    }
    this.pos = saved;
    this.out.unmodelled = unmodelled;
    return false;
  }

  // ---------- words ----------

  private readWord(): ShellWord {
    const start = this.pos;
    let text = "";
    let dynamic = false;
    const atStart = (): boolean => text === "";
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (" \t\r\n;&|()<>".includes(char)) {
        // `<(` inside a word is still a process substitution.
        if ((char === "<" || char === ">") && this.peek(1) === "(" && !atStart()) {
          this.pos += 1;
          const inner = this.balanced("(", ")");
          this.nested(inner);
          text += `${char}(${inner})`;
          dynamic = true;
          continue;
        }
        break;
      }
      if (char === "\\") {
        const next = this.peek(1);
        if (this.windows && next !== " " && next !== "\t") {
          text += "\\";
          this.pos += 1;
        } else if (next === "\n") {
          this.pos += 2;
        } else if (next === "") {
          this.out.unmodelled = true;
          this.pos += 1;
        } else {
          text += next;
          this.pos += 2;
        }
      } else if (char === "'" && !this.windows) {
        // cmd.exe quotes nothing with `'`: there it is an ordinary character.
        const end = this.src.indexOf("'", this.pos + 1);
        if (end === -1) {
          this.out.unmodelled = true;
          text += this.src.slice(this.pos + 1);
          this.pos = this.src.length;
        } else {
          text += this.src.slice(this.pos + 1, end);
          this.pos = end + 1;
        }
      } else if (char === '"') {
        this.pos += 1;
        const inner = this.readDoubleQuoted();
        text += inner.text;
        dynamic ||= inner.dynamic;
      } else if (char === "$") {
        const part = this.readDollar();
        text += part.text;
        dynamic ||= part.dynamic;
      } else if (char === "`") {
        text += this.readBackticks();
        dynamic = true;
      } else if (char === "*" || char === "?") {
        text += char;
        dynamic = true;
        this.pos += 1;
      } else if (char === "[") {
        // A wildcard only with a closing bracket later in the word.
        const rest = this.src.slice(this.pos + 1).split(/[\s;&|()<>]/, 1)[0] ?? "";
        if (rest.includes("]")) dynamic = true;
        text += char;
        this.pos += 1;
      } else if (char === "{") {
        const rest = this.src.slice(this.pos + 1).split(/[\s;&|()<>]/, 1)[0] ?? "";
        const close = rest.indexOf("}");
        if (close !== -1 && /,|\.\./.test(rest.slice(0, close))) dynamic = true;
        text += char;
        this.pos += 1;
      } else if (char === "~" && atStart()) {
        const next = this.peek(1);
        if (next !== "" && next !== "/" && !" \t\r\n;&|()<>".includes(next)) dynamic = true;
        text += char;
        this.pos += 1;
      } else if (this.windows && (char === "%" || char === "!")) {
        // `%NAME%` and `!NAME!` are replaced as the line runs: what the word is, is not known.
        dynamic = true;
        text += char;
        this.pos += 1;
      } else if (this.windows && char === "^") {
        // cmd.exe's escape: the next character stands for itself.
        text += this.peek(1);
        this.pos += 2;
      } else {
        text += char;
        this.pos += 1;
      }
    }
    return { text, dynamic, quoted: /["'\\]/.test(this.src.slice(start, this.pos)) };
  }

  private readDoubleQuoted(): ShellWord {
    let text = "";
    let dynamic = false;
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (char === '"') {
        this.pos += 1;
        return { text, dynamic };
      }
      if (char === "\\" && !this.windows) {
        const next = this.peek(1);
        if (next === "\n") this.pos += 2;
        else if ('$`"\\'.includes(next) && next !== "") {
          text += next;
          this.pos += 2;
        } else {
          text += "\\";
          this.pos += 1;
        }
      } else if (char === "$") {
        const part = this.readDollar();
        text += part.text;
        dynamic ||= part.dynamic;
      } else if (char === "`") {
        text += this.readBackticks();
        dynamic = true;
      } else {
        // cmd.exe replaces `%NAME%` and `!NAME!` inside double quotes as well.
        if (this.windows && (char === "%" || char === "!")) dynamic = true;
        text += char;
        this.pos += 1;
      }
    }
    this.out.unmodelled = true;
    return { text, dynamic };
  }

  /** What starts with `$` at the current position. */
  private readDollar(): ShellWord {
    const next = this.peek(1);
    if (next === "(") {
      this.pos += 1;
      const start = this.pos;
      const inner = this.balanced("(", ")");
      if (inner.startsWith("(") && inner.endsWith(")") && this.src[this.pos - 2] === ")") {
        this.expansionsIn(inner.slice(1, -1));
      } else {
        if (this.shiftInGuess) this.out.unmodelled = true;
        this.nested(inner);
      }
      return { text: `$${this.src.slice(start, this.pos)}`, dynamic: true };
    }
    if (next === "{") {
      this.pos += 1;
      const inner = this.balanced("{", "}");
      this.expansionsIn(inner);
      return { text: `\${${inner}}`, dynamic: true };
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
      return { text: `$${name[0]}`, dynamic: true };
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
  private readBackticks(): string {
    const start = this.pos;
    let inner = "";
    this.pos += 1;
    while (this.pos < this.src.length) {
      const char = this.peek();
      if (char === "`") {
        this.pos += 1;
        this.nested(inner);
        return this.src.slice(start, this.pos);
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
    return this.src.slice(start);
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
      else if (char === "$") inner.readDollar();
      else if (char === "`") inner.readBackticks();
      else inner.pos += 1;
    }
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
          const body = token.body === undefined ? {} : { body: token.body };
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
  return out;
}
