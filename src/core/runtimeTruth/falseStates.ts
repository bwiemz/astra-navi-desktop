import {
  isHonestFailureOrNegation,
  isHypotheticalClause,
  matchNotGuardedByPassivePrefix,
  normalizeTextForTruthChecks,
} from "./claimPatterns.ts";
import { splitAssertionClauses } from "./clauseSplitter.ts";
import { DEVICE_ACTION_WORDS, DID_THAT_RE, type DeviceActionWords } from "./deviceActionWords.ts";
import { saysStateHolds, statesSaidToHold } from "./deviceStates.ts";
import { inferReceiptActionKinds } from "./receiptMatching.ts";
import type { VerifiedToolReceipt } from "./types.ts";

/**
 * What a sentence says is in effect though `failed`, the call that was to bring it about, did not.
 * A clause that is asked, supposed or denied says nothing of the kind. With `nothingElseDone`,
 * "I cancelled it" can only mean that call as well.
 */
export function falseStateAfter(
  rawSentence: string,
  failed: VerifiedToolReceipt,
  nothingElseDone: boolean,
): Pick<DeviceActionWords, "kind" | "label"> | undefined {
  const kinds = inferReceiptActionKinds(failed);
  const rows = DEVICE_ACTION_WORDS.filter((words) => kinds.includes(words.kind));
  const meant = failed.meantState;
  const wasToChange = kinds.some((kind) => kind !== "read_only" && kind !== "file_read");
  if (rows.length === 0 && meant === undefined && !(nothingElseDone && wasToChange)) return undefined;
  for (const clause of splitAssertionClauses(normalizeTextForTruthChecks(rawSentence))) {
    if (clause.isQuestion || isHypotheticalClause(clause.text) || isHonestFailureOrNegation(clause.text)) continue;
    const row = rows.find((words) => matchNotGuardedByPassivePrefix(new RegExp(words.state, "i"), clause.text));
    if (meant !== undefined && statesSaidToHold(clause.text).length > 0) {
      if (!saysStateHolds(clause.text, meant)) continue;
      return row ?? rows[0] ?? { kind: meant.endsWith(" on") ? "service_start" : "service_stop", label: meant };
    }
    if (row) return row;
    // "I cancelled that" after he said no calls the thing off, unless it was itself to cancel something.
    const calledOff =
      failed.callOutcome !== "failed" &&
      failed.callOutcome !== "done" &&
      !kinds.includes("reminder_cancel") &&
      /\bcancell?ed\b/i.test(clause.text);
    if (nothingElseDone && wasToChange && !calledOff && DID_THAT_RE.test(clause.text)) {
      return rows[0] ?? { kind: "command", label: failed.tool };
    }
  }
  return undefined;
}
