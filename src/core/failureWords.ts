import { FAILURE_WORDS, REFUSAL_WORDS, type FailureWords } from "../shared/plainWords.ts";
import { isContextOverflow } from "./contextFit.ts";
import { brainNotHere } from "./engine/shared.ts";
import { brainNeedsGraphicsCard, classifyError, isOfflineRefusal } from "./selfRepair/signature.ts";

/**
 * An error in everyday words, with the one thing to do about it. The error's own text is not in
 * them: it belongs under "Technical details", scrubbed as today.
 */
export function failureWords(error: unknown): FailureWords {
  if (isContextOverflow(error)) return REFUSAL_WORDS["too-long"];
  const missing = brainNotHere(error);
  if (missing) return missing.words;
  const card = brainNeedsGraphicsCard(error);
  if (card !== null) return REFUSAL_WORDS[card];
  if (isOfflineRefusal(error)) return REFUSAL_WORDS.offline;
  return FAILURE_WORDS[classifyError(error)];
}
