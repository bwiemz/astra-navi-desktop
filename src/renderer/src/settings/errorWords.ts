import {
  FAILURE_WORDS,
  FILE_WORDS,
  NO_NETWORK_WORDS,
  STOPPED_WORDS,
  type FailureWords,
} from "../../../shared/plainWords.ts";

/** What a failed call said, without the wrapping Electron puts round a handler's message. */
function said(error: unknown): string {
  if (!(error instanceof Error)) return "";
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

/** Messages written by a machine for a programmer, and which everyday words stand for them. */
const MACHINE_WORDS: readonly (readonly [pattern: RegExp, words: FailureWords])[] = [
  [/\bENOENT\b/, FAILURE_WORDS.enoent],
  [/\b(?:ENOSPC|EDQUOT)\b|^Insufficient disk space\b/, FILE_WORDS.full],
  [/\bE(?:ACCES|PERM|ROFS)\b/, FILE_WORDS.refused],
  [/\bE(?:BUSY|TXTBSY)\b/, FILE_WORDS.busy],
  [/\bdoes not match the SHA-256\b/, FAILURE_WORDS.digest],
  [/\b(?:operation|request) was aborted\b|\bAbortError\b/, STOPPED_WORDS],
  [/\bECONNREFUSED\b/, FAILURE_WORDS.econnrefused],
  [/\b(?:ETIMEDOUT|UND_ERR_\w*TIMEOUT)\b/, FAILURE_WORDS.timeout],
  [
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ENETUNREACH|EHOSTUNREACH)\b|\bfetch failed\b/,
    NO_NETWORK_WORDS,
  ],
  [/\b(?:Type|Reference|Range|Syntax)Error\b|\bis not a function\b|\bof (?:undefined|null)\b/, FAILURE_WORDS.programming],
  [/\bE(?:IO|EXIST|MFILE|PIPE)\b/, FAILURE_WORDS.other],
];

/** The words for an error no sentence was written for; `null` when it came with one of its own. */
export function problemWords(error: unknown): FailureWords | null {
  const text = said(error);
  return MACHINE_WORDS.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

/** Why something failed, in one sentence. A machine's own message follows it in brackets. */
export function ipcErrorText(error: unknown, fallback: string): string {
  const text = said(error);
  const words = problemWords(error);
  return words ? `${words.sentence} (${text.slice(0, 160)})` : text || fallback;
}
