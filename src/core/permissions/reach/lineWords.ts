import { isAbsolute } from "node:path";
import type { ShellPart, ShellWord } from "../../shellWords.ts";
import type { Input } from "./fileCommands.ts";
import type { GitList } from "./gitCommands.ts";
import { lookUp } from "./onDisk.ts";
import {
  ANY,
  BRACE,
  FROM_LIST,
  hasMark,
  LISTED,
  locate,
  ONE,
  type Operand,
  physical,
  SEEN,
  SET,
  SPLIT,
  STAR,
  type Target,
  writtenOut,
} from "./operands.ts";
import {
  allFolders,
  eitherFile,
  eitherStack,
  type Folder,
  GIVEN,
  MAX_VALUES,
  NOTHING,
  type Outcome,
  placeInStack,
  type Said,
  type ShellState,
  takesInFolder,
  union,
  unique,
  UNKNOWN,
} from "./shellState.ts";

/**
 * What the words of a line stand for, and what is read by their names: variables, the output of
 * other commands and the files a line writes itself are filled in as far as they are known. What
 * that costs is counted here.
 */

/** One thing read, in one of the folders the shell may be in. */
export interface Lookup extends Target, Omit<Operand, "text" | "from" | "loose"> {
  /** The line did something before that may have put there what is not there now. */
  mayAppear?: true;
}

/** What one command reads. */
export interface Reach {
  /** One entry for each folder the shell may be in: it is really in one of them. */
  choices: Lookup[][];
}

export interface CommandReach {
  reaches: Reach[];
  /**
   * What of the line was not worked out: "some" where it runs what it does not spell out itself,
   * "too much" when it goes on for longer than is followed.
   */
  unread: "nothing" | "some" | "too much";
}

/**
 * What may be worked out for one line, counted in characters put together one by one, each of
 * which takes about a quarter of a microsecond. It is worked out in one go, so this keeps that to
 * a few hundredths of a second and a few megabytes; what takes more is not followed, however short
 * the line is (`X=$X$X$X; ...`).
 */
const MOST_WORK = 150_000;

/** What each character of a text costs that is only looked through or put to another. */
export const PER_CHARACTER = 1 / 4;
export const PER_LOOKUP = 25;
/** What each name of a file costs before it is known whether that one was named already. */
const PER_NAME = 25;
/** Files that say what git is to ignore. */
export const IGNORE_FILE = /\.gitignore|info[\\/]exclude/i;
/** Thrown where a line takes more to follow than is allowed for one; `commandReach` catches it. */
export class TooMuch extends Error {}

/** `~+`, `~-` and `~2` at the beginning of a word: folders the shell has a sign for. */
const FOLDER_SIGN = /^~([+-]?)(\d+)?(?<=[+\-\d])(?=\/|$)/;

const isSet = ({ kind, ...part }: ShellPart): boolean =>
  kind === "wildcard" && "text" in part && part.text === "[";

export abstract class LineWords {
  readonly reaches: Reach[] = [];
  unread: CommandReach["unread"] = "nothing";
  private workLeft = MOST_WORK;
  private readonly known = new Set<string>();
  private readonly foldersThere = new Map<string, boolean | null>();
  protected readonly workspace: string;
  protected readonly home: string;
  protected readonly windows: boolean;
  /** What ran last prints. */
  protected printed: Said = UNKNOWN;
  protected readonly outputs = new Map<string, Said>();
  /** What `<(...)` gives to read, by the name its place is held with. */
  private readonly streams: Said[] = [];
  /** What git printed names of, each with what is known of these names without asking git. */
  private readonly lists: (GitList & { names: string; line: string })[] = [];
  /** Above 0 while something is followed that the line need not run. */
  private guessing = 0;
  /** What is followed has only one of the values it is followed with. */
  private isUndecided = false;
  /** Something has run by now, wherever on the line, that may have made files or folders. */
  protected acted = false;
  /** Git may have been told of files it is told to ignore, or be told so no longer. */
  protected tookIgnored = false;
  /** What was in some file may not be there any more (`sed -i`). */
  protected rewrote = false;

  /** Something runs that is not known, but for what else is on the line: that may be it. */
  protected abstract runsUnknown(state: ShellState): void;

  constructor(workspace: string, home: string, windows: boolean) {
    this.workspace = workspace;
    this.home = home;
    this.windows = windows;
  }

  /** Takes `work` from what is left for this line, and gives the line up when that is not enough. */
  protected readonly spend = (work: number): void => {
    this.workLeft -= work;
    if (this.workLeft < 0) throw new TooMuch();
  };

  /** What is known when the shell may be in either of two states. */
  protected either(a: ShellState | null, b: ShellState | null): ShellState | null {
    if (!a || !b || a === b) return a ?? b;
    let { variables, undecided } = a;
    if (variables !== b.variables || undecided !== b.undecided) {
      this.spend(a.variables.size + b.variables.size + a.undecided.size + b.undecided.size);
      const [merged, unsure] = [new Map(variables), new Set([...undecided, ...b.undecided])];
      for (const name of new Set([...a.variables.keys(), ...b.variables.keys()])) {
        const [one, other] = [a.variables.get(name) ?? [ANY], b.variables.get(name) ?? [ANY]];
        if (one === other) continue;
        const values = union(one, other);
        this.spend(values.length);
        merged.set(name, values.length > MAX_VALUES ? [ANY] : values);
        if (values.length > Math.min(one.length, other.length)) unsure.add(name);
      }
      [variables, undecided] = [merged, unsure];
    }
    const folders = (one: readonly Folder[], other: readonly Folder[]): readonly Folder[] => {
      if (one === other) return one;
      this.spend(one.length * other.length);
      return allFolders(one, other);
    };
    if (a.files !== b.files) this.spend(a.files.size + b.files.size);
    if (a.made !== b.made) this.spend(a.made.size + b.made.size);
    if (a.functions !== b.functions) this.spend(a.functions.size + b.functions.size);
    return {
      ...a,
      folders: folders(a.folders, b.folders),
      before: a.before && b.before ? folders(a.before, b.before) : (a.before ?? b.before),
      stack: a.stack === b.stack ? a.stack : this.eitherStack(a.stack, b.stack),
      variables,
      undecided,
      files: a.files === b.files ? a.files : eitherFile(a.files, b.files),
      made: a.made === b.made ? a.made : new Set([...a.made, ...b.made]),
      wrote: a.wrote || b.wrote,
      removed: a.removed || b.removed,
      gitWrote: a.gitWrote || b.gitWrote,
      stopsOnFailure: a.stopsOnFailure && b.stopsOnFailure,
      looseGlobs: a.looseGlobs || b.looseGlobs,
      functions:
        a.functions === b.functions ? a.functions : new Map([...a.functions, ...b.functions]),
    };
  }

  private eitherStack(a: ShellState["stack"], b: ShellState["stack"]): ShellState["stack"] {
    this.spend((a?.length ?? 0) + (b?.length ?? 0));
    return eitherStack(a, b);
  }

  /** The state after a command whose success is not asked about. */
  protected settled({ yes, no, expect }: Outcome): ShellState | null {
    if (expect === "yes" && yes) return yes;
    if (expect === "no" && no) return no;
    return this.either(yes, no);
  }

  /** The line runs something that is not worked out. */
  protected missed(): void {
    if (this.unread === "nothing" && this.guessing === 0) this.unread = "some";
  }

  /** Follows what need not run: what it reads is then only what the line may read. */
  protected guess<T>(run: () => T): T {
    this.guessing += 1;
    const result = run();
    this.guessing -= 1;
    return result;
  }

  /** The shell with `args` for `$1`, `$2` and `$@`; with null, with what `before` has for them. */
  protected given(
    state: ShellState,
    args: readonly string[] | null,
    before: ShellState["variables"] = new Map(),
  ): ShellState {
    this.spend(state.variables.size);
    const variables = new Map(state.variables);
    for (const name of GIVEN) {
      const values =
        args === null
          ? before.get(name)
          : /\d/.test(name)
            ? [args[Number(name) - 1] ?? ""]
            : args.length > MAX_VALUES
              ? [ANY]
              : args;
      if (values) variables.set(name, values);
      else variables.delete(name);
    }
    return { ...state, variables };
  }

  protected prints(names: readonly string[], text?: string, some?: true): void {
    this.printed = names.length === 0 ? NOTHING : { names, text, ...(some ? { some } : {}) };
  }

  /** What a shell of its own leaves behind: the files it changed, not the folder it was in. */
  protected keepDeeds(state: ShellState, after: ShellState): ShellState {
    const { files, made, wrote, removed, gitWrote } = after;
    return { ...state, files, made, wrote, removed, gitWrote };
  }

  protected asInput({ names, text, some }: Said): Input {
    return {
      piped: true,
      names,
      ...(text === undefined ? {} : { text }),
      ...(some ? { some } : {}),
    };
  }

  /** Whether a word is only one of the things it may stand for. */
  protected hasOneOf({ parts = [] }: ShellWord, { undecided }: ShellState): boolean {
    return parts.some((part) =>
      part.kind === "variable"
        ? undecided.has(part.name)
        : part.kind === "unknown" &&
          part.script !== undefined &&
          this.outputs.get(part.script)?.some === true,
    );
  }

  /** What is fed to a command as it stands on the line. */
  protected fed(text: string): Input {
    // Which names a `$` in it stands for is known only once it is run.
    return this.asInput(/[$`]/.test(text) ? { names: [ANY], text } : this.spelledOut(text));
  }

  /** A text with the names that are in it. */
  private spelledOut(text: string): Said {
    this.spend(text.length * PER_CHARACTER);
    const words = text.split(/\s+/).filter(Boolean);
    return { names: words.length > MAX_VALUES ? [ANY] : words, text };
  }

  /** What is read line by line. */
  protected linesIn({ names, text }: Input): readonly string[] {
    if (text === undefined) return names;
    this.spend(text.length * PER_CHARACTER);
    const lines = text.split("\n").map((line) => line.trim());
    const said = unique(lines).filter(Boolean);
    return said.length > MAX_VALUES ? [ANY] : said;
  }

  protected valueOf(name: string, state: ShellState): readonly string[] {
    const known = state.variables.get(name);
    if (known) return known;
    if (name === "HOME") return [this.home];
    if (name === "PWD") return this.pathsIn(state.folders);
    if (name === "OLDPWD") return this.pathsIn(state.before);
    return [ANY];
  }

  private pathsIn(folders: readonly Folder[] | null): readonly string[] {
    return folders?.map(({ path, loose }) => (loose ? `${path}/${ANY}` : path)) ?? [ANY];
  }

  /** What a value outside of quotes becomes: words of its own, in which wildcards act. */
  private takenApart(value: string, state: ShellState): string {
    // Where words end can be told in another way.
    if (/\S/.test(state.variables.get("IFS")?.join("") ?? "")) return ANY;
    return value
      .replace(/\s+/g, SPLIT)
      .replaceAll("*", STAR)
      .replaceAll("?", ONE)
      .replaceAll("[", SET);
  }

  private valuesOfPart(part: ShellPart, state: ShellState): readonly string[] {
    switch (part.kind) {
      case "text":
        return [this.windows ? part.text.replace(/%[^%\s]+%|![^!\s]+!/g, ANY) : part.text];
      case "wildcard":
        if (state.looseGlobs) return [ANY];
        return [part.text === "*" ? STAR : part.text === "?" ? ONE : SET];
      case "brace":
        return [BRACE];
      case "variable": {
        const values = this.valueOf(part.name, state);
        return part.quoted ? values : values.map((value) => this.takenApart(value, state));
      }
      case "unknown": {
        if (part.script === undefined) return [ANY];
        const { names, text } = this.outputs.get(part.script) ?? UNKNOWN;
        if (text !== undefined) {
          const said = text.replace(/(?<!\n)\n+$/, "");
          return [part.quoted ? said : this.takenApart(said, state)];
        }
        return names.length === 0 ? [""] : names;
      }
    }
  }

  /** What a word may stand for, before the shell takes it apart. */
  protected values(word: ShellWord, state: ShellState): readonly string[] {
    const made = this.valuesAsWritten(word, state);
    // In quotes it is a word like any other.
    if (!word.dynamic || !made.some((value) => FOLDER_SIGN.test(value))) return made;
    return unique(made.flatMap((value) => this.withFolder(value, state)));
  }

  /** `~-/app`, `~2`: the folder before this one, or one that was put aside. */
  private withFolder(value: string, state: ShellState): readonly string[] {
    const [sign = "", way = "", count] = FOLDER_SIGN.exec(value) ?? [];
    if (sign === "") return [value];
    const { stack } = state;
    const at = count === undefined || !stack ? null : placeInStack(stack, way, Number(count));
    const folders =
      count === undefined
        ? way === "+"
          ? state.folders
          : state.before
        : at === 0
          ? state.folders
          : at !== null && stack?.at(-at);
    // Without such a folder the shell leaves the word as it is.
    if (!folders && (stack || count === undefined)) return [value];
    return this.pathsIn(folders || null).map((path) => path + value.slice(sign.length));
  }

  private valuesAsWritten(word: ShellWord, state: ShellState): readonly string[] {
    if (!word.dynamic) return [word.text];
    const [stream] = word.scripts ?? [];
    if (/^[<>]\(/.test(word.text) && stream !== undefined) {
      // A file of its own; the commands in it were read.
      this.streams.push(this.outputs.get(stream) ?? UNKNOWN);
      return [`${SEEN}${this.streams.length - 1}`];
    }
    if (!word.parts) return [ANY];
    if (state.looseGlobs && word.parts.some((part) => isSet(part))) return [ANY];
    let made: readonly string[] = [""];
    for (const part of word.parts) {
      const next = this.valuesOfPart(part, state);
      const [only = ""] = next;
      const length =
        next.length === 1
          ? made.length * only.length
          : next.reduce((sum, value) => sum + value.length, 0) * made.length;
      // What was put together so far is written out again for each of several values.
      const again = next.length === 1 ? 0 : made.reduce((sum, value) => sum + value.length, 0);
      this.spend(made.length + length + again * next.length);
      const [start = ""] = made;
      made =
        made.length === 1 && next.length === 1
          ? [start + only]
          : made.flatMap((one) => next.map((value) => one + value));
      if (made.length > MAX_VALUES) made = [ANY];
    }
    return unique(made);
  }

  /** The arguments a word becomes, for each value it may have. */
  protected expand(word: ShellWord, state: ShellState): string[][] {
    const given = this.allGiven(word, state);
    if (given !== null) return [given];
    const quotedEmpty = word.text === "" && word.quoted === true;
    const budget = { left: MAX_VALUES * 2 };
    return this.values(word, state).map((made) => {
      const written = made.split(SPLIT).flatMap((value) => {
        if (!value.includes(BRACE)) return [value];
        // Each brace that is written out writes all of the word again.
        this.spend(value.length);
        return braces(value, budget, this.spend);
      });
      this.spend(written.length);
      return unique(written).filter((value) => value !== "" || quotedEmpty);
    });
  }

  /** What `$@` and `$*` stand for, which is all that was given and not one of it; else null. */
  private allGiven({ parts = [] }: ShellWord, state: ShellState): string[] | null {
    const [part] = parts;
    if (parts.length !== 1 || part?.kind !== "variable" || !/^[@*]$/.test(part.name)) return null;
    if (state.undecided.has(part.name)) return null;
    const all = this.valueOf(part.name, state);
    this.spend(all.reduce((sum, value) => sum + value.length, all.length));
    if (part.quoted) return part.name === "@" ? [...all] : [all.join(" ")];
    return all.flatMap((value) => this.takenApart(value, state).split(SPLIT)).filter(Boolean);
  }

  /** The same for each word, all in one list. */
  protected expandAll(words: readonly ShellWord[], state: ShellState): string[] {
    return words.flatMap((word) => this.expand(word, state).flat());
  }

  // ---------- commands ----------

  /** Follows what has, if `isOne`, only one of the values it is followed with. */
  protected withOneOf<T>(isOne: boolean, run: () => T): T {
    const before = this.isUndecided;
    this.isUndecided ||= isOne;
    const result = run();
    this.isUndecided = before;
    return result;
  }

  /** The files of `state` once `text` was written to `names`. */
  protected withFiles(
    state: ShellState,
    names: readonly string[],
    text: string | null,
  ): ShellState["files"] {
    if (names.length === 0) return state.files;
    this.spend(state.files.size + names.length * PER_LOOKUP);
    const files = new Map(state.files);
    for (const name of names) {
      for (const path of this.pathsOf(name, state)) {
        const before = files.get(path);
        if (before && text) this.spend((before.length + text.length) * PER_CHARACTER);
        // With one line more it is told to ignore more, but for `!taxes`.
        this.tookIgnored ||= IGNORE_FILE.test(name) && (text === null || text.includes("!"));
        // What was in it may still be: it is not looked at which of the two it is.
        files.set(path, before && text !== null ? `${before}\n${text}` : text);
      }
    }
    return files;
  }

  protected pathsOf(name: string, state: ShellState): string[] {
    if (hasMark(name)) return [];
    return state.folders.flatMap(({ path, loose }) =>
      loose ? [] : [locate(name, path, false, this.home).path],
    );
  }

  /** What is in files the line itself writes, or gives as `<(...)`. */
  protected contentsOf(names: readonly string[], state: ShellState): Said {
    const stream = names.length === 1 ? this.streamOf(names[0] ?? "") : null;
    if (stream) return stream;
    const texts = names.map((name) => this.contentOf(name, state) ?? null);
    if (texts.length === 0 || texts.some((text) => text === null)) return UNKNOWN;
    const length = texts.reduce((sum, text) => sum + (text?.length ?? 0), 0);
    this.spend(length * PER_CHARACTER);
    return this.spelledOut(texts.join("\n"));
  }

  /** What `<(...)` gives to read, by the name its place is held with. */
  private streamOf(name: string): Said | null {
    return /^\uE004\d+$/.test(name) ? (this.streams[Number(name.slice(1))] ?? UNKNOWN) : null;
  }

  /** The same of one; null when the line writes it but does not say what, undefined for others. */
  protected contentOf(name: string, state: ShellState): string | null | undefined {
    const handle = /^(?:-|\/dev\/stdin|\/(?:dev|proc\/self)\/fd\/(\d+))$/.exec(name);
    // What the others were opened for is not kept apart.
    if (handle) return /[1-9]/.test(handle[1] ?? "") ? null : (state.input.text ?? null);
    const stream = this.streamOf(name);
    if (stream) return stream.text ?? null;
    if (state.files.size === 0) return undefined;
    const found = this.pathsOf(name, state).map((path) => state.files.get(path));
    return found.length === 0
      ? undefined
      : found.every((one) => one === found[0])
        ? found[0]
        : null;
  }

  /** The shell after `NAME=value ...`, of which each may be made of those before it. */
  protected assigned(words: readonly ShellWord[], state: ShellState): ShellState {
    if (words.length === 0) return state;
    return this.withVariables(state, (set, sofar) => {
      for (const word of words) {
        const name = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+)?=/.exec(word.text);
        if (!name?.[1]) continue;
        const skip = name[0].length;
        const values =
          name[2] || name[3]
            ? [ANY]
            : this.values(word, sofar).map((value) => value.slice(skip).replaceAll(SPLIT, " "));
        set(name[1], values, !name[2] && !name[3] && this.hasOneOf(word, sofar));
      }
    });
  }

  /** The shell with other variables; `change` is given it to look at as they are set. */
  protected withVariables(
    state: ShellState,
    change: (
      set: (name: string, values: readonly string[], isUndecided?: boolean) => void,
      sofar: ShellState,
    ) => void,
  ): ShellState {
    this.spend(state.variables.size + state.undecided.size);
    const variables = new Map(state.variables);
    const undecided = new Set(state.undecided);
    const after = { ...state, variables, undecided };
    change((name, values, isUndecided = false) => {
      this.spend(1 + values.length);
      // Every bash started from here on runs that file first.
      if (name === "BASH_ENV" && values.some((value) => value !== "")) this.runsUnknown(after);
      if (name === "DIRSTACK") after.stack = null;
      variables.set(name, values.length > MAX_VALUES ? [ANY] : values);
      if (isUndecided) undecided.add(name);
      else undecided.delete(name);
    }, after);
    return after;
  }

  /** `locate`, for a word of which even the beginning may not be known: then it may be anywhere. */
  protected located(text: string, { path, loose }: Folder, opened = false): Target {
    const anywhere =
      text.startsWith(ANY) &&
      takesInFolder({ path: this.workspace, loose: true }, { path, loose: false });
    return locate(text, anywhere ? this.workspace : path, loose && !anywhere, this.home, opened);
  }

  /** Whether a folder is there, and all that `text` goes through; null when not looked up. */
  protected isFolder(folder: string, text: string): boolean | null {
    const written = writtenOut(text, this.home);
    // `nope/..` fails where there is no `nope`: its `..` is not taken away here.
    const path = isAbsolute(written) ? written : `${folder}/${written}`;
    const known = this.foldersThere.get(path);
    if (known !== undefined) return known;
    this.spend(PER_LOOKUP);
    const there = lookUp(path);
    const found = there === "unknown" ? null : there === "folder";
    this.foldersThere.set(path, found);
    return found;
  }

  /** Arguments that are paths by their look, or any at all of a program that reads files. */
  protected namedPaths(args: readonly string[], anyWord: boolean): Operand[] {
    return args.flatMap((arg) => {
      const equals = arg.indexOf("=");
      if (arg.startsWith("-") && equals <= 0) return [];
      const written = arg.startsWith("-") ? arg.slice(equals + 1) : arg;
      const text = written.replace(/^file:(?:\/\/(?:localhost(?=\/))?)?/i, "");
      if (text === "" || text.length > 4096 || hasMark(text)) return [];
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return [];
      return anyWord || /[\\/.~]/.test(text) ? [{ text }] : [];
    });
  }

  /** The word that stands for one of the names in the list that git prints for `line`. */
  protected listedAs(line: string, list: GitList & { names: string }): string {
    // The same one each time round a loop.
    const isIt = (one: (typeof this.lists)[number]): boolean =>
      one.line === line && one.folder === list.folder && one.names === list.names;
    this.spend(this.lists.length);
    const known = this.lists.findIndex(isIt);
    if (known === -1) this.lists.push({ ...list, line });
    return `${LISTED}${known === -1 ? this.lists.length - 1 : known}${LISTED}`;
  }

  /** A word with what is known of such names instead. */
  protected withoutLists(word: string): string {
    if (!word.includes(LISTED)) return word;
    return word.replace(FROM_LIST, (_, index: string) => this.lists[Number(index)]?.names ?? ANY);
  }

  /** An operand that is a name from a list of git's: git is asked what that may be. */
  private fromList(operand: Operand, { path, loose }: Folder): readonly Operand[] {
    if (!operand.text.includes(LISTED)) return [operand];
    const [, index] = /^\uE007(\d+)\uE007$/.exec(operand.text) ?? [];
    const list = index === undefined ? undefined : this.lists[Number(index)];
    if (!list || loose || operand.from !== undefined || physical(path) !== list.folder) {
      return [{ ...operand, text: this.withoutLists(operand.text) }];
    }
    return list.operands.map((one) => ({ ...one, unsure: true }));
  }

  private lookup(operand: Operand, folder: Folder): Lookup {
    const { text, from, loose, whole, ...how } = operand;
    // What has a folder of its own to start from is git's.
    const target =
      from === undefined
        ? this.located(text, folder, true)
        : locate(text, from, loose ?? false, this.home);
    return {
      ...target,
      ...how,
      ...(whole ? { whole } : {}),
      ...(this.guessing > 0 || this.isUndecided ? { unsure: true } : {}),
    };
  }

  protected add(state: ShellState, operands: readonly Operand[]): void {
    this.addChoices(
      state.folders.map(() => operands),
      state,
    );
  }

  /** What is read in each of the folders the shell may be in. */
  protected addChoices(operands: readonly (readonly Operand[])[], state: ShellState): void {
    if (operands.every((own) => own.length === 0)) return;
    // What git is told to ignore may have been changed as well.
    const isChanged = this.acted || this.rewrote || state.files.size > 0;
    const choices = state.folders.map((folder, index) => {
      const lookups = new Map<string, Lookup>();
      const own = (operands[index] ?? []).flatMap((operand) => this.fromList(operand, folder));
      const length = own.reduce((sum, { text }) => sum + text.length, 0);
      this.spend(length * PER_CHARACTER + own.length * PER_NAME);
      for (const operand of own) {
        const { notIgnored, ...lookup } = this.lookup(operand, folder);
        if (lookup.rest.some((name) => name.includes(SEEN))) continue;
        lookups.set(JSON.stringify(lookup), {
          ...lookup,
          ...(this.acted ? { mayAppear: true } : {}),
          ...(notIgnored && !isChanged ? { notIgnored } : {}),
        });
      }
      // Of one file named twice, what is on disk is looked up once.
      this.spend(lookups.size * PER_LOOKUP);
      return [...lookups.values()];
    });
    if (choices.every((lookups) => lookups.length === 0)) return;
    const key = JSON.stringify(choices);
    if (this.known.has(key)) return;
    this.known.add(key);
    this.reaches.push({ choices });
  }
}

/** `{a,b}` written out; what cannot be, or is too much, is any text. */
function braces(word: string, budget: { left: number }, spend: (work: number) => void): string[] {
  const open = word.indexOf(BRACE);
  if (open === -1) return [word];
  const before = word.slice(0, open);
  budget.left -= 1;
  if (budget.left < 0) return [before + ANY];
  spend(word.length);
  const choices: string[] = [];
  let depth = 0;
  let start = open + 1;
  let end = -1;
  for (let i = open + 1; i < word.length && end === -1; i += 1) {
    const char = word[i];
    if (char === BRACE) depth += 1;
    else if (char === "," && depth === 0) {
      choices.push(word.slice(start, i));
      start = i + 1;
    } else if (char === "}") {
      if (depth === 0) end = i;
      else depth -= 1;
    }
  }
  if (end === -1) return [before + ANY];
  choices.push(word.slice(start, end));
  const after = word.slice(end + 1);
  if (choices.length < 2 || choices.length > MAX_VALUES) return [before + ANY + after];
  return choices.flatMap((choice) => braces(before + choice + after, budget, spend));
}
