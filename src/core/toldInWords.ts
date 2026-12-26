import { replaceInternalCaptain } from "./characterLayer.ts";
import type { ShipEvent } from "./initiative.ts";
import type { VisualCaptureTarget } from "./riskRules.ts";

/** One thing the app told in its own words while her model slept, as she is to know of it. */
export interface ToldInWords {
  /** What she would have been given to tell. */
  text: string;
  /** What he was told, as far as she may repeat it. */
  words: string;
  /** `text` holds something written by a program or a web page. */
  outsideText?: boolean;
  /** `text` holds something read off pictures of these windows. */
  seenOnScreen?: readonly VisualCaptureTarget[];
}

/** Her side of something told that quotes text from outside, which she may not repeat as hers. */
export const TOLD_FROM_OUTSIDE = "That is what I told you just now, in the app's own words.";

const TOLD_IN_PART =
  "Your model was asleep, so the app told Captain this in its own words. What came from outside in it (calendar titles, log lines) is left out here: look it up when asked about it.";

export function toldInWords(
  event: Pick<ShipEvent, "text" | "plain" | "known" | "outsideText" | "seenOnScreen">,
  userAddress?: string,
): ToldInWords {
  if (event.known !== undefined) {
    return { text: replaceInternalCaptain(TOLD_IN_PART, userAddress), words: event.known };
  }
  if (!event.outsideText && !event.seenOnScreen) {
    return { text: event.text, words: event.plain ?? event.text };
  }
  return {
    text: event.text,
    words: TOLD_FROM_OUTSIDE,
    outsideText: true,
    ...(event.seenOnScreen ? { seenOnScreen: event.seenOnScreen } : {}),
  };
}
