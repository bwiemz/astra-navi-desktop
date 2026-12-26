import { extractClaimMinCardinality } from "./claimEntities.ts";
import { DEVICE_ACTION_WORDS, DEVICE_WORDS_RES, type DeviceActionWords } from "./deviceActionWords.ts";
import { kindOfState, statesSaidToBeMade } from "./deviceStates.ts";
import type { ExtractedCompletionClaim } from "./types.ts";

/** He may have had one reminder or five, so "all your reminders" says no number. */
const ALL_OF_THEM_RE = /\b(?:all|every|each)\b/gi;

/**
 * Adds what a clause claims was switched, set or cancelled on the computer. `addWhereSaid` adds the
 * claim of one row of the table where the clause makes it.
 */
export function addDeviceClaims(
  claims: ExtractedCompletionClaim[],
  clause: string,
  addWhereSaid: (words: DeviceActionWords) => void,
): void {
  if (!DEVICE_WORDS_RES.some((re) => re.test(clause))) return;
  const before = claims.length;
  for (const words of DEVICE_ACTION_WORDS) addWhereSaid(words);
  if (claims.length > before) addStatesSaidToBeMade(claims, clause);
  const cancelled = claims.find((claim) => claim.kind === "reminder_cancel");
  const several = cancelled && extractClaimMinCardinality(clause.replace(ALL_OF_THEM_RE, " "), "reminder_cancel");
  if (several) cancelled.minReceiptCount ??= several;
}

/**
 * "Turned off Wi-Fi and Do Not Disturb": each thing named is a claim of its own, whichever of them
 * stands next to the verb.
 */
function addStatesSaidToBeMade(claims: ExtractedCompletionClaim[], clause: string): void {
  for (const state of statesSaidToBeMade(clause)) {
    const kind = kindOfState(state);
    if (kind === undefined) continue;
    let claim = claims.find((one) => one.kind === kind);
    if (!claim) {
      claim = { kind, targets: [] };
      claims.push(claim);
    }
    (claim.states ??= []).push(state);
  }
}
