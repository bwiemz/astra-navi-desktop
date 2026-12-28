import {
  ASSIGNMENT,
  shellTokens,
  type HereDocument,
  type LineToken,
  type ShellWord,
} from "./shellWords.ts";

/**
 * How the commands of a line hang together: what runs after what, on which condition, in a
 * shell of its own or not. `shellWords.ts` says what the words are; this says where a `cd` in
 * one command is still in force for the next.
 *
 * Reading never fails. What does not fit the grammar (text that is not shell at all, say) is
 * read as commands one after the other, so nothing a line names is dropped.
 */

export interface ShellRedirect {
  op: string;
  target: ShellWord;
  document?: HereDocument;
}

export type ShellTree =
  | {
      kind: "command";
      assignments: ShellWord[];
      words: ShellWord[];
      redirects: ShellRedirect[];
    }
  | { kind: "pipeline"; stages: ShellTree[] }
  | { kind: "and" | "or"; left: ShellTree; right: ShellTree }
  /** `! body`: it succeeds when the body fails. */
  | { kind: "not"; body: ShellTree }
  | { kind: "list"; items: { tree: ShellTree; background: boolean }[] }
  /** `( ... )`: what it changes ends with it. */
  | { kind: "subshell"; body: ShellTree }
  /** `while ...; done < list`: the redirections are for all that runs in it. */
  | { kind: "redirected"; redirects: ShellRedirect[]; body: ShellTree }
  | { kind: "if"; condition: ShellTree; body: ShellTree; otherwise: ShellTree | null }
  | {
      kind: "loop";
      /** The variable of a `for`, and the words it goes through. */
      variable: string | null;
      values: ShellWord[];
      condition: ShellTree | null;
      body: ShellTree;
    }
  | { kind: "case"; branches: ShellTree[] }
  /** `name() { ... }`: runs nothing yet. */
  | { kind: "function"; name: string; body: ShellTree };

type CommandNode = Extract<ShellTree, { kind: "command" }>;

const SEPARATORS: ReadonlySet<string> = new Set([";", "\n", "&"]);
const CASE_ENDS: ReadonlySet<string> = new Set([";;", ";&", ";;&"]);
/** Words that end a list when they stand where a command would. */
const CLOSING_WORDS: ReadonlySet<string> = new Set([
  "then", "elif", "else", "fi", "do", "done", "esac", "}",
]); // prettier-ignore

/** Brackets and compound commands inside one another; deeper, their contents are read as one list. */
const MAX_DEPTH = 64;

class TreeReader {
  private at = 0;
  private depth = 0;
  private readonly tokens: readonly LineToken[];
  private readonly windows: boolean;
  /** False when a word or sign was met that has no place there in what is read here. */
  understood = true;

  constructor(tokens: readonly LineToken[], windows: boolean) {
    this.tokens = tokens;
    this.windows = windows;
  }

  read(): ShellTree {
    return this.list(new Set());
  }

  private op(offset = 0): string | null {
    const token = this.tokens[this.at + offset];
    return token?.kind === "op" ? token.op : null;
  }

  /** The next word when it may be one of the shell's own: those count only unquoted. */
  private plainWord(): string | null {
    const token = this.tokens[this.at];
    if (token?.kind !== "word" || token.word.dynamic || token.word.quoted === true) return null;
    return token.word.text;
  }

  private take(word: string): boolean {
    if (this.plainWord() !== word) return false;
    this.at += 1;
    return true;
  }

  /** To cmd.exe brackets and the words of a Unix shell are something else. */
  private misread(): void {
    this.understood &&= this.windows;
  }

  private skipNewlines(): void {
    while (this.op() === "\n") this.at += 1;
  }

  /** Commands up to one of `ends` (a closing word or operator), which is left unread. */
  private list(ends: ReadonlySet<string>): ShellTree {
    const items: { tree: ShellTree; background: boolean }[] = [];
    while (this.at < this.tokens.length) {
      const op = this.op();
      if (op !== null && op !== "(") {
        if (ends.has(op)) break;
        if (op === ")") this.misread();
        this.at += 1;
        continue;
      }
      const word = this.plainWord();
      if (word !== null && CLOSING_WORDS.has(word)) {
        if (ends.has(word)) break;
        this.misread();
        this.at += 1;
        continue;
      }
      const before = this.at;
      const tree = this.andOr();
      const background = this.op() === "&";
      if (tree) items.push({ tree, background });
      if (this.at === before) this.at += 1;
    }
    const only = items.length === 1 ? items[0] : undefined;
    return only && !only.background ? only.tree : { kind: "list", items };
  }

  private andOr(): ShellTree | null {
    let left = this.pipeline();
    for (;;) {
      const op = this.op();
      if (op !== "&&" && op !== "||") return left;
      this.at += 1;
      this.skipNewlines();
      const right = this.pipeline();
      if (!left) left = right;
      else if (right) left = { kind: op === "&&" ? "and" : "or", left, right };
    }
  }

  private pipeline(): ShellTree | null {
    const stages: ShellTree[] = [];
    // Both are about the whole pipeline, whatever their order.
    let negated = false;
    for (;;) {
      if (this.take("!")) negated = !negated;
      else if (!this.time()) break;
    }
    for (;;) {
      const stage = this.command();
      if (stage) stages.push(stage);
      const op = this.op();
      if (op !== "|" && op !== "|&") break;
      this.at += 1;
      this.skipNewlines();
    }
    const tree = stages.length > 1 ? ({ kind: "pipeline", stages } as const) : stages[0];
    return tree && negated ? { kind: "not", body: tree } : (tree ?? null);
  }

  private time(): boolean {
    if (!this.take("time")) return false;
    this.take("-p");
    return true;
  }

  private command(): ShellTree | null {
    if (this.depth >= MAX_DEPTH) return this.simple();
    this.depth += 1;
    const tree = this.anyCommand();
    this.depth -= 1;
    return tree;
  }

  private anyCommand(): ShellTree | null {
    while (this.take("!") || this.time()) {
      // Behind a `|` neither changes what runs.
    }
    if (this.op() === "(") {
      this.at += 1;
      const body = this.list(new Set([")"]));
      if (this.op() === ")") this.at += 1;
      return this.withRedirects({ kind: "subshell", body });
    }
    const compound = this.compound();
    return compound ? this.withRedirects(compound) : this.simple();
  }

  private compound(): ShellTree | null {
    switch (this.plainWord()) {
      case "{": {
        this.at += 1;
        const body = this.list(new Set(["}"]));
        this.take("}");
        return body;
      }
      case "if":
        this.at += 1;
        return this.ifBody();
      case "while":
      case "until": {
        const isUntil = this.take("until");
        if (!isUntil) this.at += 1;
        const condition = this.list(new Set(["do"]));
        return this.loopBody(null, [], isUntil ? { kind: "not", body: condition } : condition);
      }
      case "for":
      case "select":
        return this.forLoop();
      case "case":
        return this.caseBody();
      case "function": {
        this.at += 1;
        const token = this.tokens[this.at];
        if (token?.kind !== "word") return this.command();
        this.at += 1;
        if (this.op() === "(" && this.op(1) === ")") this.at += 2;
        return this.definition(token.word.text);
      }
      default:
        return null;
    }
  }

  private definition(name: string): ShellTree | null {
    this.skipNewlines();
    const body = this.command();
    return body && { kind: "function", name, body };
  }

  private ifBody(): ShellTree {
    const condition = this.list(new Set(["then", "fi"]));
    this.take("then");
    const body = this.list(new Set(["elif", "else", "fi"]));
    let otherwise: ShellTree | null = null;
    if (this.take("elif")) return { kind: "if", condition, body, otherwise: this.ifBody() };
    if (this.take("else")) otherwise = this.list(new Set(["fi"]));
    this.take("fi");
    return { kind: "if", condition, body, otherwise };
  }

  private loopBody(
    variable: string | null,
    values: ShellWord[],
    condition: ShellTree | null,
  ): ShellTree {
    this.take("do");
    const body = this.list(new Set(["done"]));
    this.take("done");
    return { kind: "loop", variable, values, condition, body };
  }

  private forLoop(): ShellTree {
    this.at += 1;
    const name = this.plainWord();
    if (name !== null && name !== "do") this.at += 1;
    this.skipNewlines();
    const values: ShellWord[] = [];
    if (this.take("in")) {
      for (;;) {
        const token = this.tokens[this.at];
        if (token?.kind !== "word") break;
        values.push(token.word);
        this.at += 1;
      }
    } else if (this.tokens[this.at]?.kind === "word") {
      // `for /d %d in (*) do ...`, for cmd.exe: what is in the brackets is no command.
      while (this.at < this.tokens.length && this.plainWord() !== "do") this.at += 1;
    }
    while (this.op() !== null && SEPARATORS.has(this.op() ?? "")) this.at += 1;
    return this.loopBody(name, values, null);
  }

  private caseBody(): ShellTree {
    this.at += 1;
    while (this.at < this.tokens.length && !this.take("in")) this.at += 1;
    const branches: ShellTree[] = [];
    while (this.at < this.tokens.length) {
      this.skipNewlines();
      if (this.take("esac")) break;
      if (this.op() === "(") this.at += 1;
      while (this.at < this.tokens.length && this.op() !== ")") this.at += 1;
      this.at += 1;
      branches.push(this.list(new Set([...CASE_ENDS, "esac"])));
      if (CASE_ENDS.has(this.op() ?? "")) this.at += 1;
    }
    return { kind: "case", branches };
  }

  /** With the redirections after a compound command, if there are any. */
  private withRedirects(body: ShellTree): ShellTree {
    const redirects: ShellRedirect[] = [];
    while (this.redirect(redirects)) {
      // Each one is read into the list.
    }
    return redirects.length === 0 ? body : { kind: "redirected", redirects, body };
  }

  private redirect(into: ShellRedirect[]): boolean {
    const token = this.tokens[this.at];
    if (token?.kind !== "redirect") return false;
    this.at += 1;
    const target = this.tokens[this.at];
    if (target?.kind === "word") {
      this.at += 1;
      into.push({
        op: token.op,
        target: target.word,
        ...(token.document ? { document: token.document } : {}),
      });
    }
    return true;
  }

  /** The words up to `]]`, between which `(`, `&&` and `<` are signs of the test itself. */
  private test(): ShellWord[] {
    const words: ShellWord[] = [];
    while (this.at < this.tokens.length) {
      const isEnd = this.plainWord() === "]]";
      const token = this.tokens[this.at];
      this.at += 1;
      if (token?.kind === "word") words.push(token.word);
      if (isEnd) return words;
    }
    this.misread();
    return words;
  }

  /** `(a b)` behind `name=`: a list of which each word may be what the variable gives. */
  private array(name: ShellWord): ShellWord {
    this.at += 1;
    const scripts = [...(name.scripts ?? [])];
    for (; this.at < this.tokens.length && this.op() !== ")"; this.at += 1) {
      const token = this.tokens[this.at];
      if (token?.kind === "word") scripts.push(...(token.word.scripts ?? []));
    }
    this.at += 1;
    const parts = [{ kind: "text", text: name.text } as const, { kind: "unknown" } as const];
    return { text: name.text, dynamic: true, parts, ...(scripts.length > 0 ? { scripts } : {}) };
  }

  private simple(): ShellTree | null {
    const command: CommandNode = { kind: "command", assignments: [], words: [], redirects: [] };
    for (;;) {
      if (this.redirect(command.redirects)) continue;
      const token = this.tokens[this.at];
      if (token?.kind !== "word") break;
      const isTest = command.words.length === 0 && this.plainWord() === "[[";
      this.at += 1;
      if (isTest) {
        command.words.push(token.word, ...this.test());
        continue;
      }
      if (this.op() === "(" && /=$/.test(token.word.text) && ASSIGNMENT.test(token.word.text)) {
        const list = this.array(token.word);
        (command.words.length === 0 ? command.assignments : command.words).push(list);
        continue;
      }
      if (command.words.length === 0 && ASSIGNMENT.test(token.word.text)) {
        command.assignments.push(token.word);
      } else command.words.push(token.word);
    }
    const [name] = command.words;
    if (
      name &&
      command.words.length === 1 &&
      this.op() === "(" &&
      this.op(1) === ")" &&
      this.depth < MAX_DEPTH
    ) {
      this.at += 2;
      return this.definition(name.text);
    }
    const empty =
      command.words.length + command.assignments.length + command.redirects.length === 0;
    // No command goes on with a bracket, but `!(app)` is a pattern to a shell told so.
    if (!empty && this.op() === "(") this.misread();
    return empty ? null : command;
  }
}

/**
 * Reads a command line; `windows` reads its words as cmd.exe would. `understood` is false when
 * the tree may well not be what the shell makes of the line: a quote that is never closed, a
 * bracket out of its place.
 */
export function parseShell(
  line: string,
  windows = process.platform === "win32",
): { tree: ShellTree; understood: boolean } {
  const { tokens, understood } = shellTokens(line, windows);
  const reader = new TreeReader(tokens, windows);
  const tree = reader.read();
  return { tree, understood: understood && reader.understood };
}
