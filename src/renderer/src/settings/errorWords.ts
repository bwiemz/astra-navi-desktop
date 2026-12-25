import { machineTextWords, type FailureWords } from "../../../shared/plainWords.ts";

/** What a failed call said, without the wrapping Electron puts round a handler's message. */
function said(error: unknown): string {
  if (!(error instanceof Error)) return "";
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

/** The words for an error no sentence was written for; `null` when it came with one of its own. */
export function problemWords(error: unknown): FailureWords | null {
  return machineTextWords(said(error));
}

/** The machine's own words, for those who want them; `null` when the error came with a sentence. */
export const machineWords = (error: unknown): string | null =>
  problemWords(error) ? said(error) : null;

/** One sentence for a change that could not be saved: that it was not, and why. */
export function notSavedText(error: unknown): string {
  const plain = problemWords(error)?.sentence;
  if (/\bnothing was (?:saved|changed)\b/i.test(said(error))) return said(error);
  const why = plain ? plain.charAt(0).toLowerCase() + plain.slice(1) : said(error);
  return why ? `Your change was not saved: ${why}` : "Your change was not saved.";
}

/** Why something failed, in one sentence. A machine's own message follows it in brackets. */
export function ipcErrorText(error: unknown, fallback: string): string {
  const text = said(error);
  const words = problemWords(error);
  return words ? `${words.sentence} (${text.slice(0, 160)})` : text || fallback;
}
