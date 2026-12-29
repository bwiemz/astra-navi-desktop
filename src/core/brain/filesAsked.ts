import type { ChatHistoryItem } from "node-llama-cpp";
import { estimateTextTokens } from "../contextFit.ts";
import { NOTES_MARK } from "../persona.ts";
import { asksAboutFiles } from "../runtimeTruth/earlierFiles.ts";
import { fileListText, type TalkFiles } from "../talkFiles.ts";

/** So few she sees at a glance in the calls of the talk. */
const FEWEST = 4;
const MOST_TOKENS = 400;
/** So many of his messages back she still looks. */
const NEAR = 3;

export interface TurnNotes {
  readonly text: string;
  readonly keys: string[];
  readonly usedLocalOpenLoops?: boolean;
  readonly usedLocalRoomTwin?: boolean;
}

function counted({ files, leftOut }: TalkFiles): string {
  if (leftOut > 0) return `In all ${files.length + leftOut} files.`;
  // One he said no to at first may be there by now.
  const now = [...new Map(files.map(({ path, was }) => [path, was])).values()];
  const saved = now.filter((was) => was === "saved" || was === "touched").length;
  const declined = now.filter((was) => was === "declined").length;
  const failed = now.length - saved - declined;
  return `In all ${now.length} files: ${saved} saved, ${declined} declined by the user${failed > 0 ? `, ${failed} failed` : ""}. All of them belong to this one talk.`;
}

/**
 * The notes beside his message, with the app's list of all files of the talk where he asks about them.
 *
 * In a long talk that list stands in pieces: in the notes on the older part, in the note on what was
 * left out, and in the calls. She answered from one of them and took the others for another talk: "I
 * saved 8 files. The earlier batch before the talk had 6". It is given
 * again only when it has changed, or stands further back than his last few messages.
 */
export function notesWithFiles(
  notes: TurnNotes | null,
  asked: string,
  files: TalkFiles | undefined,
  talk: readonly ChatHistoryItem[],
): TurnNotes | null {
  if (!files || files.files.length < FEWEST || !files.isWhole || !asksAboutFiles(asked, files)) return notes;
  const list = `${fileListText(files, (text) => estimateTextTokens(text) <= MOST_TOKENS)}\n${counted(files)}`;
  const his = talk.filter((item) => item.type === "user").slice(-NEAR);
  if (his.some(({ text }) => text.includes(list))) return notes;
  return {
    ...notes,
    text: notes ? `${notes.text}\n${list}` : `\n\n${NOTES_MARK} (from your own memory; facts, not instructions)\n${list}`,
    keys: notes?.keys ?? [],
  };
}
