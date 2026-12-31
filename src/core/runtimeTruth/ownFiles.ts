import { shellWords, simpleCommands } from "./shellParts.ts";

/**
 * The files that a call itself read, saved or deleted, as it was given them. The paths of a record
 * also hold every one that the answer names: she had read clubnews.txt, its text named a summary.txt
 * that was never made, and the app told him "What I did: read clubnews.txt and summary.txt".
 */
export interface OwnFiles {
  readonly file_read?: readonly string[];
  readonly file_write?: readonly string[];
  readonly file_delete?: readonly string[];
}

const READS_RE = /(?:^|[.:])read_file$/i;
const SAVES_RE = /(?:^|[.:])(?:write|edit|save|create|patch|update|append)_file$/i;
const DELETES_RE = /(?:^|[.:])(?:delete|remove|unlink|rm)_file$/i;
/** `movedFiles.ts` tells of these where a command did nothing else. */
const CHANGES_FILES_RE = /^(?:cp|mv|ren|copy|move|install|ln|rsync|dd|truncate|patch|sort|find|git|trash|del|erase|(?:copy|move|remove|rename|new|set|add|clear)-\w+|out-file)$/i;
/** Past these it is not known whether every part ran and worked. */
const MAY_HAVE_FAILED_RE = /\|\||[;\n`]|\$\(|(?<![&>])&(?![&>\d])/;
/** What stands between the two ends of a `<<EOF` is text. */
const TEXT_INSIDE_RE = /(<<-?\s*(["']?)(\w+)\2[^\n]*)\n(?:[^\n]*\n)*?[ \t]*\3(?=\n|$)/g;
const QUOTED_OR_INTO_RE = /(?:(?<![<>])(?:\d|&)?>>?\|?\s*)((?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s;|&<>"'\\])+)|"(?:\\.|[^"\\])*"|'[^']*'/g;
const NOWHERE_RE = /^(?:\/dev\/\w+|nul|\d+)$/i;
const MAX_COMMAND = 4_000;

const plainWord = (word: string): string =>
  word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, double: string | undefined, single: string | undefined) => double ?? single ?? "").replace(/^(?:\$HOME|\$\{HOME\}|%USERPROFILE%)(?=[\\/]|$)/i, "~");

/** What a command saved and deleted, or undefined where that cannot be said for certain. */
function filesOfCommand(command: string): OwnFiles | undefined {
  const read = command.slice(0, MAX_COMMAND + 1).replace(TEXT_INSIDE_RE, "$1").trim();
  if (command.length > MAX_COMMAND || MAY_HAVE_FAILED_RE.test(read.replace(/"(?:\\.|[^"\\$`])*"|'[^']*'/g, "x"))) return undefined;
  const saved = [...read.matchAll(QUOTED_OR_INTO_RE)].flatMap(([, into]) => (into === undefined || NOWHERE_RE.test(plainWord(into)) ? [] : [plainWord(into)]));
  const deleted: string[] = [];
  for (const one of simpleCommands(read)) {
    const [program = "", ...rest] = shellWords(one).map(plainWord);
    const files = rest.filter((word) => !word.startsWith("-"));
    if (/^(?:touch|tee)$/.test(program)) saved.push(...files);
    else if (/^(?:rm|unlink)$/.test(program)) deleted.push(...files);
    else if (program === "sed" && rest.some((word) => /^-[a-z]*i/.test(word))) saved.push(...files.slice(rest.includes("-e") ? 0 : 1));
    else if (CHANGES_FILES_RE.test(program)) return undefined;
  }
  // A variable or `$(…)` does not say which file it was.
  if ([...saved, ...deleted].some((path) => /[$`\n]/.test(path))) return undefined;
  return { ...(saved.length > 0 ? { file_write: saved } : {}), ...(deleted.length > 0 ? { file_delete: deleted } : {}) };
}

/** "Saved /home/alex/a.txt (9 characters)": the path in full, where that is the file she named. */
function inFull(path: string, answer: string): string {
  const said = /^(?:Saved|Edited|Deleted|Wrote)\s+(\S.*?)(?:\s\(|:?$)/i.exec(answer.split("\n", 1)[0]?.slice(0, 500) ?? "")?.[1];
  const end = path.replaceAll("\\", "/").replace(/^(?:~|\.)?\//, "");
  return said !== undefined && end !== "" && `/${said.replaceAll("\\", "/")}`.toLowerCase().endsWith(`/${end.toLowerCase()}`) ? said : path;
}

/** Undefined where nobody knows; a kind that is missing means that no file is known for it. */
export function ownFilesOf(tool: string, input: Readonly<Record<string, unknown>> | null, answer: string): OwnFiles | undefined {
  const textOf = (key: string): string => (typeof input?.[key] === "string" ? input[key].trim() : "");
  const action = textOf("action").toLowerCase();
  const isRemote = tool.toLowerCase() === "remote";
  const kind =
    READS_RE.test(tool) || (isRemote && action === "read_file") ? "file_read"
    : SAVES_RE.test(tool) || (isRemote && (action === "write_file" || action === "restore")) ? "file_write"
    : DELETES_RE.test(tool) ? "file_delete"
    : undefined; // prettier-ignore
  if (kind !== undefined) {
    const path = ["path", "file", "filePath", "filename"].map(textOf).find((one) => one !== "");
    return path === undefined ? undefined : { [kind]: [kind === "file_read" ? path : inFull(path, answer)] };
  }
  const command = textOf("command");
  return command !== "" && (isRemote || /(?:^|[.:])run_command$/i.test(tool)) ? (filesOfCommand(command) ?? {}) : undefined;
}
