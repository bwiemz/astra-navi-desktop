import type { ChatHistoryItem, ChatModelResponse } from "node-llama-cpp";
import { movedBy } from "./runtimeTruth/movedFiles.ts";
import { onlyLooks } from "./runtimeTruth/lookOnlyCommands.ts";
import { isDeclinedOrRefusedToolResult, isFailedToolResult } from "./toolFailureWords.ts";
import type { TracedCall } from "./trace.ts";

/**
 * The files that came up in a talk, as the calls have them and not as a model remembers them.
 *
 * When a long talk is made smaller, a small model writes notes on the older part. After the third
 * time the files of the beginning were gone from them, and she named the fifth one as the first. So
 * the app keeps the names itself, in a list above the notes that no model writes or shortens. What
 * she says of an earlier file can be held against it, too.
 */
export interface TalkFile {
  readonly path: string;
  /** `touched`: saved, and then a command named it, so nobody knows how it is now. */
  readonly was: "saved" | "declined" | "failed" | "touched";
  /** What was to be written into it, where the talk still has the call. It does not go into the list. */
  readonly text?: string;
  /** Declined or failed, and then a command that ran named it: it may have made the file. */
  readonly mayBeThere?: true;
}

/** One message of his before this one, with the calls that followed it. */
export interface EarlierTurn {
  readonly said: string;
  /** Not his words: the app told her of something. */
  readonly isEvent: boolean;
  readonly calls: readonly TracedCall[];
}

export interface TalkFiles {
  /** In the order of the talk. */
  readonly files: readonly TalkFile[];
  /** How many were left out after the first {@link HEAD}, for want of room. */
  readonly leftOut: number;
  /** False where an older part of the talk is known only from a model's notes. */
  readonly isWhole: boolean;
  /** Of all calls of the talk, he said no only to such as save a file: "you said no to reading it" is false then. */
  readonly saidNoOnlyToSaving?: true;
  /** The last turns that still stand in the talk word for word, oldest first. */
  readonly turns?: readonly EarlierTurn[];
  /** Whether that is the whole talk. */
  readonly hasAllTurns?: boolean;
}

const HEADING = "Files of this talk, oldest first, as the app recorded them:";
/** Of the exchanges left out of one request (`contextFit.ts`): the notes ahead of them have the others. */
const HEADING_OF_A_PART = "Files of those turns, oldest first, as the app recorded them:";
const NO_FILES: TalkFiles = { files: [], leftOut: 0, isWhole: false };
const WORDS: Record<TalkFile["was"], string> = {
  saved: "saved",
  declined: "not saved, declined by the user",
  failed: "not saved, the call failed",
  touched: "saved, and later part of a command",
};
const LINE_RE = /^- (saved|not saved, declined by the user|not saved, the call failed|saved, and later part of a command), in (.+?): (.+)$/;
const LEFT_OUT_RE = /^- \((\d+) more, not listed\)$/;
/** The first ones stay whatever happens: "what was the first file?" is asked more than any other. */
export const HEAD = 3;
const BETWEEN = " | ";

const SAVES_A_FILE_RE = /(?:^|[.:])(?:write|save|create)_file$/i;
const RUNS_A_COMMAND_RE = /(?:^|[.:])run_command$/i;
const MAY_READ_RE = /\b(?:cat|bat|less|more|head|tail|grep|rg|find|fd|ls|tree|open|xdg-open|sed|awk|cp|rsync|sort|cut|wc|file|stat|curl|wget|python\d?|node|perl)\b|</;
/** Other tools that may change, move or delete a file whose name they were given or told of. */
const MAY_CHANGE_A_FILE_RE = /delet|remov|mov|renam|edit|writ|patch|organize|repl|worker|scout|operate|remote|mission/i;
/** A longer text is not looked through for what she says is in it. */
const LONGEST_TEXT = 20_000;
const SAVED_AS_RE = /^Saved (.+) \(\d+ characters\)/;

type Call = Extract<ChatModelResponse["response"][number], { type: "functionCall" }>;

export const nameOfFile = (path: string): string => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
const folderOfFile = (path: string): string => path.slice(0, path.length - nameOfFile(path).length).replace(/(?<=[^\\/:])[\\/]$/, "");

/** On one line and without the signs that the list is written with. */
const plain = (text: string, most: number): string => text.replace(/[|\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replaceAll(": ", ":").trim().slice(0, most);

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** The list at the head of the notes, and the notes without it. */
export function takeFileList(notes: string): { readonly list: TalkFiles; readonly rest: string } {
  const heading = [HEADING, HEADING_OF_A_PART].find((one) => notes.startsWith(one));
  if (heading === undefined) return { list: NO_FILES, rest: notes };
  const lines = notes.slice(heading.length).replace(/^\n/, "").split("\n");
  const files: TalkFile[] = [];
  let leftOut = 0;
  let read = 0;
  for (const line of lines) {
    const [, more] = LEFT_OUT_RE.exec(line) ?? [];
    const [, words, folder = "", names = ""] = LINE_RE.exec(line) ?? [];
    if (more !== undefined) leftOut += Number(more);
    else if (words !== undefined) {
      const was = (Object.keys(WORDS) as TalkFile["was"][]).find((one) => WORDS[one] === words) ?? "touched";
      const joint = folder === "." || /[\\/]$/.test(folder) ? "" : folder.includes("\\") ? "\\" : "/";
      for (const name of names.split(BETWEEN)) files.push({ path: `${folder === "." ? "" : folder}${joint}${name}`, was });
    } else break;
    read += 1;
  }
  return { list: { files, leftOut, isWhole: true }, rest: lines.slice(read).join("\n").trim() };
}

function written(files: readonly TalkFile[]): string[] {
  const lines: string[] = [];
  let before = "";
  for (const { path, was } of files) {
    const head = `- ${WORDS[was]}, in ${folderOfFile(path) || "."}: `;
    if (head === before) lines[lines.length - 1] += `${BETWEEN}${nameOfFile(path)}`;
    else lines.push(`${head}${nameOfFile(path)}`);
    before = head;
  }
  return lines;
}

/** The list in words, with as many of the files as `fits` lets in: the first and the newest. */
export function fileListText({ files, leftOut }: TalkFiles, fits: (text: string) => boolean, heading = HEADING): string {
  if (files.length === 0) return "";
  const head = files.slice(0, HEAD);
  let tail = files.slice(HEAD);
  for (;;) {
    const gone = leftOut + files.length - head.length - tail.length;
    const text = [heading, ...written(head), ...(gone > 0 ? [`- (${gone} more, not listed)`] : []), ...written(tail)].join("\n");
    if (tail.length === 0 || fits(text)) return text;
    tail = tail.slice(Math.max(1, Math.ceil(tail.length / 10)));
  }
}

const LEADS_THERE_RE = /[\\/]/;
const LEADS_FROM_THE_TOP_RE = /^(?:~|[a-z]:)?[\\/]/i;

/** A call that was made once more is only answered with that, so its path may be the short one. */
function isSameFile(one: string, other: string): boolean {
  if (one === other) return true;
  const [short, whole] = LEADS_FROM_THE_TOP_RE.test(one) ? [other, one] : [one, other];
  return !LEADS_FROM_THE_TOP_RE.test(short) && LEADS_FROM_THE_TOP_RE.test(whole) && whole.replaceAll("\\", "/").endsWith(`/${short.replaceAll("\\", "/")}`);
}

/** Whether a no to this call can have been one to saving a file only, with nothing to read in it. */
export function onlySaves(tool: string, command = ""): boolean {
  return SAVES_A_FILE_RE.test(tool) || (RUNS_A_COMMAND_RE.test(tool) && command !== "" && !MAY_READ_RE.test(command));
}

/** The files that came up in `items`, after those of `before`. */
export function filesOfTalk(items: readonly ChatHistoryItem[], before?: TalkFiles): TalkFiles {
  const files: TalkFile[] = [...(before?.files ?? [])];
  const isOfName = (name: string) => (one: TalkFile): boolean => nameOfFile(one.path).toLowerCase() === name.toLowerCase();
  let saidNoOnlyToSaving = before === undefined || before.saidNoOnlyToSaving === true;

  const saw = (call: Call): void => {
    const result = textOf(call.result);
    const params = (call.params ?? {}) as { path?: unknown; command?: unknown; content?: unknown };
    if (isDeclinedOrRefusedToolResult(result) && !onlySaves(call.name, textOf(params.command))) saidNoOnlyToSaving = false;
    if (SAVES_A_FILE_RE.test(call.name)) {
      const path = plain(SAVED_AS_RE.exec(result)?.[1] ?? textOf(params.path), 300);
      if (path === "") return;
      const was = isDeclinedOrRefusedToolResult(result) ? "declined" : result === "" || isFailedToolResult(result) ? "failed" : "saved";
      const content = textOf(params.content);
      const text = content !== "" && content.length <= LONGEST_TEXT ? { text: content } : {};
      const name = nameOfFile(path);
      // Put right: a file whose first try failed is there after all.
      const failed = was === "saved" ? files.findIndex((one) => one.was === "failed" && isOfName(name)(one)) : -1;
      if (failed !== -1) files.splice(failed, 1);
      const known = files.findIndex((one) => isSameFile(one.path, path) && (one.was === was || (was === "saved" && one.was === "touched")));
      if (known === -1) files.push({ path, was, ...text });
      else files[known] = { path: LEADS_FROM_THE_TOP_RE.test(path) ? path : (files[known]?.path ?? path), was, ...text };
      return;
    }
    const isCommand = RUNS_A_COMMAND_RE.test(call.name);
    if ((!isCommand && !MAY_CHANGE_A_FILE_RE.test(call.name)) || isDeclinedOrRefusedToolResult(result)) return;
    const command = isCommand ? textOf(params.command) : `${JSON.stringify(params)}\n${result}`;
    if (command === "" || (isCommand && onlyLooks(command))) return;
    const moves = isCommand && !isFailedToolResult(result) ? movedBy(command) : undefined;
    const names = command.toLowerCase();
    for (const [at, file] of files.entries()) {
      if (!names.includes(nameOfFile(file.path).toLowerCase())) continue;
      if ((file.was === "declined" || file.was === "failed") && !isFailedToolResult(result)) files[at] = { ...file, mayBeThere: true };
      if (file.was !== "saved") continue;
      const move = moves?.find(({ from }) => isOfName(nameOfFile(from))(file));
      const isWell = move !== undefined && LEADS_THERE_RE.test(move.to) && !move.to.startsWith("~");
      if (move?.isCopy) continue;
      files[at] = isWell ? { ...file, path: plain(move.to, 300), was: "saved" } : { ...file, was: "touched" };
    }
  };

  for (const item of items) {
    if (item.type !== "model") continue;
    for (const part of item.response) if (typeof part === "object" && part.type === "functionCall") saw(part);
  }
  return { files, leftOut: before?.leftOut ?? 0, isWhole: before?.isWhole ?? true, ...(saidNoOnlyToSaving ? { saidNoOnlyToSaving } : {}) };
}

/** "Did you set the reminder?" is asked soon after, or not at all. */
const TURNS_KEPT = 12;

/** The last turns of a talk, for a question on what was done in them. */
export function turnsOfTalk(items: readonly ChatHistoryItem[]): EarlierTurn[] {
  const starts = items.flatMap((item, at) => (item.type === "user" ? [at] : [])).slice(-TURNS_KEPT);
  return starts.map((start, index) => {
    const [first, ...after] = items.slice(start, starts[index + 1]);
    const text = first?.type === "user" ? first.text.trimStart() : "";
    const calls = after.flatMap((item) => (item.type === "model" ? item.response : [])).flatMap((part): TracedCall[] => {
      if (typeof part !== "object" || part.type !== "functionCall") return [];
      const result = typeof part.result === "string" ? part.result : JSON.stringify(part.result ?? "");
      const outcome = isDeclinedOrRefusedToolResult(result) ? "declined" : isFailedToolResult(result) ? "failed" : "done";
      return [{ tool: part.name, input: JSON.stringify(part.params ?? {}), result, outcome, asked: false, ms: 0 }];
    });
    // What the app puts after his words comes after an empty line.
    const [said = ""] = text.split(/\n\s*\n/);
    return { said: said.slice(0, 4_000), isEvent: text.startsWith("[event]"), calls };
  });
}

/**
 * The files of the exchanges that a request has no room for, in words.
 *
 * The notes on them are written after her reply, and his next message stops that. When he answered
 * fast, they were never finished: the oldest exchanges were cut off the request, and she said of
 * three files that they had never come up. `ahead` are the files that the request still names in the
 * notes ahead of the cut: of those only what became different is said again.
 */
export class FilesLeftOut {
  private readonly ahead: TalkFiles | null;
  private readonly all: TalkFiles;

  private constructor(ahead: TalkFiles | null, all: TalkFiles) {
    this.ahead = ahead;
    this.all = all;
  }

  /** `told`: those of a request that was cut before and is cut again. */
  static after(ahead: TalkFiles | null, told: TalkFiles = NO_FILES): FilesLeftOut {
    const { files, leftOut } = ahead ?? NO_FILES;
    return new FilesLeftOut(ahead, { files: [...files, ...told.files], leftOut: leftOut + told.leftOut, isWhole: ahead?.isWhole ?? true });
  }

  /** With those of one more exchange. */
  and(items: readonly ChatHistoryItem[]): FilesLeftOut {
    return new FilesLeftOut(this.ahead, filesOfTalk(items, this.all));
  }

  /** With those of the notes, once these are left out as well. */
  andTheNotes(): FilesLeftOut {
    return new FilesLeftOut(null, this.all);
  }

  text(fits: (text: string) => boolean): string {
    if (this.ahead === null) return fileListText(this.all, fits);
    const { files } = this.ahead;
    const added = this.all.files.filter(({ path, was }) => !files.some((one) => one.path === path && one.was === was));
    return fileListText({ files: added, leftOut: 0, isWhole: false }, fits, HEADING_OF_A_PART);
  }
}
