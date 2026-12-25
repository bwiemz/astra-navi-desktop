import type { ChatHistoryItem } from "node-llama-cpp";

/**
 * Whether a message only greets, thanks, laughs, asks how she is or says how a day was, all in set
 * phrases. She answers that well without thinking it over first, so his answer begins sooner.
 *
 * Every word of it has to be one of a phrase below. "I" and a verb is how he says that his soup
 * was good, and also that he cannot breathe, so a message with any word not known here is thought
 * over. Nothing belongs here that could ask, wish, count, correct, claim or worry.
 */

const LONGEST_CHARS = 120;

const VERY = "(?:(?:so|really|very|pretty|quite|such) )*";
const NICE =
  "(?:good|great|nice|lovely|fun|funny|sweet|kind|cool|wonderful|amazing|awesome|beautiful|relaxing|reassuring|helpful)";
const PART_OF_DAY = "(?:day|night|evening|morning|afternoon|weekend)";
const NOW = "(?: (?:today|tonight|yesterday|again|too|so far|now))?";

const PHRASES = [
  // He comes and goes.
  "(?:hey|hi|hello|hiya|welcome back|good (?:morning|afternoon|evening|night)|goodnight|i'm (?:back|home))(?: (?:there|again|everyone))?",
  "(?:bye|bye bye|see you|talk to you|until)(?: (?:later|soon|tomorrow|tonight|then))*",
  "(?:i'm )?(?:going|off) to bed(?: now)?",
  "sleep well|sweet dreams",
  // He is glad of something, or takes note of it.
  "(?:thanks|thank you|cheers)(?: (?:so much|very much|a lot|again|for asking|for that))?",
  "(?:ok|okay|right|perfect|great|nice|cool|lovely|sweet|awesome|wow|aww|(?:ha){2,}|(?:he){2,}|lol)",
  "fair enough|(?:that )?makes sense|good to know",
  `(?:that|it)(?:'s| is| was) ${VERY}(?:an? )?${VERY}${NICE}(?: (?:of you|to hear|to know))?${NOW}`,
  // How it was.
  `(?:i|we) had (?:an? )?${VERY}(?:an? )?${NICE} (?:${PART_OF_DAY}|time|walk|dinner|lunch|breakfast|weather)${NOW}`,
  `(?:my|the) (?:${PART_OF_DAY}|dinner|lunch|breakfast|walk|weather) (?:was|is) ${VERY}${NICE}${NOW}`,
  `i'm (?:doing )?${VERY}(?:well|good|great|happy|glad)${NOW}`,
  // How she is. Only these may end in a question mark.
  "(?:how (?:are|have) you(?: doing| been| feeling)?|how(?:'s| is| was) your (?:day|night|evening|morning|weekend)|how(?:'s| is) it going|did you miss me)(?: (?:today|tonight|so far|lately|then))*\\??",
];

const SMALL_TALK_RE = new RegExp(
  `^(?:(?:and |but |well,? |oh,? |ah,? )?(?:${PHRASES.join("|")})(?:,? (?:astra|navi)\\b){0,2}\\??(?:[\\s,.!…-]+|$))+$`,
  "i",
);

const ASKS_OR_OFFERS_RE =
  /[?？]|\b(?:if you|let me know|tell me|just say|say (?:so|yes|when|the word)|whenever you|when you're ready|i (?:can|could) also)\b/i;

/** Whether she waits for his word: then "great" may be a yes to have something done. */
export function awaitsHisWord(history: readonly ChatHistoryItem[]): boolean {
  const last = history.findLast((item) => item.type === "model");
  return (
    last?.type === "model" &&
    last.response.some((part) => typeof part === "string" && ASKS_OR_OFFERS_RE.test(part))
  );
}

export function isSmallTalk(message: string): boolean {
  const text = message.trim().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
  return text.length <= LONGEST_CHARS && SMALL_TALK_RE.test(text);
}
