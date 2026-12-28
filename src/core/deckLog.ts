/**
 * The Deck Log: a readable file in her folder with one line for each milestone she notes there. She
 * reads it back (the morning briefing, the scrapbook), so what is erased goes from it as well.
 */
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { readFileNoFollow } from "./cryptoPrimitives.ts";
import { writeFileDurably } from "./durableFile.ts";
import { appendOwnerOnlyFile } from "./exportFiles.ts";
import { goes, type Erased, type WordsKept } from "./wordsKept.ts";

const STAMPED = /^- (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) {2}(.*)$/;

/** When the lines of this run were written (ms), by their digest: a line gives the minute only. */
const writtenAt = new Map<string, number>();

/** One write at a time: a line added while others are taken out would be lost. */
let writing: Promise<unknown> = Promise.resolve();

function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const turn = writing.then(work);
  writing = turn.catch(() => undefined);
  return turn;
}

const digestOf = (file: string, line: string): string =>
  createHash("sha256").update(`${file}\0${line}`).digest("hex");

export function addToDeckLog(file: string, entry: string, now = new Date()): Promise<void> {
  const time = now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const line = `- ${now.toLocaleDateString("en-CA")} ${time}  ${entry}`;
  return inTurn(async () => {
    await appendOwnerOnlyFile(file, `${line}\n`);
    writtenAt.set(digestOf(file, line), now.getTime());
  });
}

/** The whole log; empty where there is none. A link at its name is none of hers and not read. */
export async function readDeckLog(file: string): Promise<string> {
  try {
    if (!(await lstat(file)).isFile()) return "";
    return (await readFileNoFollow(file)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function lineGoes(file: string, erased: Erased, whole: string): boolean {
  const line = whole.replace(/\r$/, "");
  if (!line.trim()) return false;
  const [, day, time, entry] = STAMPED.exec(line) ?? [];
  const at = writtenAt.get(digestOf(file, line)) ?? (day ? `${day}T${time ?? ""}` : null);
  return goes(erased, [entry ?? line], at);
}

/** Its lines, also one he wrote into it himself. */
export function deckLogWords(file: string): WordsKept {
  return {
    find: async (erased) =>
      (await readDeckLog(file)).split("\n").filter((line) => lineGoes(file, erased, line)),
    drop: (erased) =>
      inTurn(async () => {
        const lines = (await readDeckLog(file)).split("\n");
        const left = lines.filter((line) => !lineGoes(file, erased, line));
        const dropped = lines.length - left.length;
        if (dropped > 0) await writeFileDurably(file, left.join("\n"));
        return { dropped };
      }),
  };
}
