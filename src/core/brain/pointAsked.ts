import type { ChatHistoryItem, ChatModelFunctionCall } from "node-llama-cpp";
import { areNotesOnly } from "../quarantinedReader.ts";

const POINT_ASKED_RE =
  /\b(?:point|item|section|paragraph|article|clause|chapter|step|rule|question|punkt|abschnitt|absatz|kapitel|artikel|paragraphe?|chapitre|étape|punto|sección|capítulo|capitolo)\s+(?:no\.?\s*|number\s+|nr\.?\s*|#)?(\d{1,3})(?![\d.,]*\d|\p{L})/giu;

/** The numbers of the points he asks for: "And point 7?", "what do sections 2 and 3 say" gives the first. */
function numbersAsked(message: string): string[] {
  return [...message.slice(0, 2_000).matchAll(POINT_ASKED_RE)].map(([, number = ""]) => number);
}

function lastRead(history: readonly ChatHistoryItem[]): { tool: string; result: string } | undefined {
  for (const item of [...history].reverse()) {
    if (item.type !== "model") continue;
    const reads = item.response.filter(
      (part): part is ChatModelFunctionCall =>
        typeof part === "object" && part.type === "functionCall" && /^read_/.test(part.name),
    );
    const last = reads.at(-1);
    if (last) return { tool: last.name, result: typeof last.result === "string" ? last.result : JSON.stringify(last.result ?? "") };
  }
  return undefined;
}

/**
 * Said with a question for a numbered point of a longer text that she has only notes on, where they
 * do not hold it. A small model makes the point up otherwise, most of all right after another one.
 */
export function pointNotInNotes(message: string, history: readonly ChatHistoryItem[]): string {
  const asked = numbersAsked(message);
  if (asked.length === 0) return "";
  const read = lastRead(history);
  if (!read || !areNotesOnly(read.result)) return "";
  const isHeld = (number: string): boolean =>
    [...read.result.matchAll(POINT_ASKED_RE)].some(([, held]) => held === number) ||
    new RegExp(String.raw`^[-*•\s]*${number}\s*[.):–-]\s`, "m").test(read.result);
  const missing = asked.find((number) => !isHeld(number));
  return missing === undefined
    ? ""
    : `(What you read before may not hold number ${missing}. If he means that text, call ${read.tool} on it again before you answer. Never fill it in from what you know.)`;
}
