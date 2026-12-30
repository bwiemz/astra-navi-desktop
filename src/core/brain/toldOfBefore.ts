import { asksAfterEarlierDeed, asksForNoDeed, doneEarlier, wishedForEarlier } from "../runtimeTruth/doneEarlier.ts";
import { asksAfterEarlierFiles } from "../runtimeTruth/earlierFiles.ts";
import { saysItIsSaved } from "../runtimeTruth/savedAfterAll.ts";
import { CpuSpanVerifier } from "../runtimeTruth.ts";
import type { TalkFiles } from "../talkFiles.ts";

/** What the talk before this turn says about a claim of hers, for the check that sends her back. */
export interface ToldOfBefore {
  /** Her claim, or his question, is on something of an earlier turn, so "nothing happened, do it now" is false. */
  readonly tellsOfBefore: boolean;
  /** He asked for nothing to be done, now or before. */
  readonly wantsNothing: boolean;
  readonly savedBefore: readonly string[];
}

/** `isUnbacked`: a claim of the reply was found to have no call behind it, of this turn or an earlier one. */
export function toldOfBefore(request: string, reply: string, files: TalkFiles | undefined, isUnbacked: boolean): ToldOfBefore {
  const savedBefore = (files?.files ?? []).filter(({ was }) => was === "saved").map(({ path }) => path);
  const wantsNothing = files !== undefined && asksForNoDeed(request) && !wishedForEarlier(request, files);
  const isOfBefore = (): boolean => {
    if (isUnbacked || !wantsNothing) return false;
    const { verified, verifiedClaimCount } = new CpuSpanVerifier().verifySync(reply, [], { request, ...(files ? { earlierFiles: files } : {}) });
    // "The summary is saved." is no claim to the verifier, only to the second look.
    const saysSo = (sentence: string): boolean => saysItIsSaved(sentence) && doneEarlier(sentence, request, files) !== undefined;
    return verified && (verifiedClaimCount > 0 || reply.split(/(?<=[.!?])\s+/).some(saysSo));
  };
  return { tellsOfBefore: asksAfterEarlierFiles(request, files) || asksAfterEarlierDeed(request, files) || isOfBefore(), wantsNothing, savedBefore };
}
