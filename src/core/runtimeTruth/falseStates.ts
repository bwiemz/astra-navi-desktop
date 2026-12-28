import {
  isHonestFailureOrNegation,
  isHypotheticalClause,
  matchNotGuardedByPassivePrefix,
  normalizeTextForTruthChecks,
} from "./claimPatterns.ts";
import { splitAssertionClauses } from "./clauseSplitter.ts";
import { DEVICE_ACTION_WORDS, DID_THAT_RE, type DeviceActionWords } from "./deviceActionWords.ts";
import { kindOfState, newsAgainst, saysAllMade, saysStateHolds, statesSaidToHold, tellsNews } from "./deviceStates.ts";
import { inferReceiptActionKinds, type UnsettledFailure } from "./receiptMatching.ts";
import { tellsItWasSoBefore } from "./reports.ts";

const EVERY_ONE_RE = /\b(?:both|all|every|each)\b/i;

/**
 * What a sentence says is in effect though the call that was to bring it about failed. A clause
 * that is asked, supposed or denied says nothing of the kind. "It was already off" tells how
 * things were before the call, and once she has looked again she may say how they are.
 *
 * With `nothingElseDone`, "I cancelled it" can only mean that call as well; `doneOtherwise` are
 * the states other calls did bring about.
 */
export function falseStateAfter(
  rawSentence: string,
  { receipt: failed, states, lookedSince }: UnsettledFailure,
  nothingElseDone: boolean,
  doneOtherwise: readonly string[] = [],
): Pick<DeviceActionWords, "kind" | "label"> | undefined {
  const kinds = inferReceiptActionKinds(failed);
  const rows = DEVICE_ACTION_WORDS.filter((words) => kinds.includes(words.kind));
  const wasToChange = kinds.some((kind) => kind !== "read_only" && kind !== "file_read");
  if (rows.length === 0 && states.length === 0 && !(nothingElseDone && wasToChange)) return undefined;
  for (const clause of splitAssertionClauses(normalizeTextForTruthChecks(rawSentence))) {
    if (clause.isQuestion || isHypotheticalClause(clause.text) || isHonestFailureOrNegation(clause.text)) continue;
    if (failed.nothingThere === true && tellsItWasSoBefore(clause.text)) continue;
    const row = lookedSince
      ? undefined
      : rows.find((words) => matchNotGuardedByPassivePrefix(new RegExp(words.state, "i"), clause.text));
    if (states.length > 0 && !lookedSince) {
      const held = states.find(
        (state) => saysStateHolds(clause.text, state, doneOtherwise) || saysAllMade(clause.text, state),
      );
      if (held !== undefined) return row ?? rows[0] ?? { kind: "command", label: held };
      // Another state than the one it was for is no lie, unless told as news that no call made.
      const said = statesSaidToHold(clause.text);
      if (said.length > 0 && !(tellsNews(clause.text) && !said.some((state) => doneOtherwise.includes(state)))) {
        continue;
      }
    }
    if (row) return row;
    // "I cancelled all your reminders" is false as soon as one of them could not be.
    const all = EVERY_ONE_RE.test(clause.text) && rows.find((words) => new RegExp(words.did, "i").test(clause.text));
    if (all) return all;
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

/** "Wi-Fi is off now", after the call that turned it on: news of a change that went the other way. */
export function falseNewsAfter(
  rawSentence: string,
  broughtAbout: readonly string[],
): Pick<DeviceActionWords, "kind" | "label"> | undefined {
  if (broughtAbout.length === 0) return undefined;
  for (const clause of splitAssertionClauses(normalizeTextForTruthChecks(rawSentence))) {
    if (clause.isQuestion || isHypotheticalClause(clause.text) || isHonestFailureOrNegation(clause.text)) continue;
    const against = newsAgainst(clause.text, broughtAbout);
    if (against !== undefined) return { kind: kindOfState(against) ?? "command", label: against };
  }
  return undefined;
}
