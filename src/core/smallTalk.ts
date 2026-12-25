/**
 * Whether a message only chats: what he did or how he liked it, a word of thanks, how she is. Such
 * a message is answered well without thinking it over first, so his answer begins sooner. Anything
 * that asks, claims, counts, worries or could want a tool is none: in doubt she thinks.
 */

const LONGEST_CHARS = 160;
const MOST_PARTS = 3;

const LEAD =
  "(?:(?:and|but|so|well|anyway|yeah|yes|oh|ah|huh|haha|hehe|hey|hi|hello|ok|okay|right|perfect|great|nice|cool|lovely|thanks|thank you|good idea|fair enough|makes sense|that makes sense|good (?:morning|evening|night)|goodnight)(?:,? (?:astra|navi))?[,! ]+)*";

/** What he says of himself or those he knows, or in answer to what she said. */
const SAID_RE = new RegExp(
  `^${LEAD}(?:(?:i|we)(?:'(?:m|re|ve|d|ll))?\\s+\\S|(?:(?:my|our)\\s+|(?:he|she|they)(?:'s|'re)?\\s+)\\S|(?:that|it)(?:'s|\\s+is|\\s+was)\\s+(?:a\\s+|so\\s+|really\\s+|very\\s+|such\\s+a\\s+)?(?:good|great|nice|lovely|funny|sweet|fun|cool|reassuring|kind|beautiful|amazing|awesome)\\b)`,
  "i",
);
const REACTION_RE = new RegExp(
  `^${LEAD}(?:ok|okay|right|perfect|great|nice|cool|lovely|thanks|thank you|bye|goodbye|see you|good (?:morning|evening|night)|goodnight|good idea|fair enough|(?:that )?makes sense|haha|hehe|wow)(?: (?:astra|navi|then|so much|a lot|again|tomorrow|later|everyone))*$`,
  "i",
);
const HOW_SHE_IS_RE = new RegExp(
  `^${LEAD}(?:how (?:are|have) you(?: doing| been| feeling)?|how(?:'s| is| was) your (?:day|night|evening|morning|weekend)|how(?:'s| is) it going|what's up|did you miss me)(?:,? (?:today|tonight|so far|going|lately|then|astra|navi))*$`,
  "i",
);

/** Words of a wish, a claim, a worry, or a matter in which a hasty answer can do harm. */
const NEEDS_THOUGHT_RE =
  /[\d`{}<>=\\/@#$%*_|~]|\b(?:you|your|yours|please|help|need|want|wish|wonder\w*|know|tell|show|explain|how|why|whether|what|which|who|should i|(?:i|we)(?:'m| am| are)?(?: just| also| still| really)? (?:think|thought|believe\w*|heard|read|reckon|guess|bet|sure|convinced|swear|noticed|forgot\w*|plan\w*|decided)|told|says?|said|claims?|wrong|true|false|lie\w*|lying|mistake|instead|leav\w*|logging off|die|died|dies|dying|dead|death|kill\w*|hurt\w*|harm\w*|suicid\w*|alone|lonely|nobody|no one|hopeless|worthless|cry\w*|depress\w*|anxi\w*|panic\w*|scared|afraid|hate\w*|funeral|divorc\w*|broke up|cancer|sick|ill|pain\w*|bleed\w*|lost|fired|drunk|drugs?|pills?|dos(?:e|es|age)|medic\w*|doctor|hospital|pregnan\w*|allerg\w*|lawyer|legal|court|police|money|invest\w*|loan|debt|tax(?:es)?|error|bug|bugs|crash\w*|fail\w*|broken|breaks?|stuck|froze\w*|freez\w*|slow|code|script|server|laptop|computer|pc|phone|app|website|wi-?fi|internet|network|password|account)\b/i;

export function isSmallTalk(message: string): boolean {
  const text = message.trim().replace(/[’‘]/g, "'");
  if (text.length === 0 || text.length > LONGEST_CHARS) return false;
  const parts = text.split(/(?<=[.!?…])\s+|\n+/).filter((part) => part.length > 0);
  if (parts.length > MOST_PARTS) return false;
  return parts.every((part) => {
    const bare = part.replace(/(?<![\s.!…])[\s.!…]+$/, "");
    if (bare.includes("?")) return HOW_SHE_IS_RE.test(bare.replace(/(?<!\?)\?+$/, ""));
    if (REACTION_RE.test(bare) || HOW_SHE_IS_RE.test(bare)) return true;
    return SAID_RE.test(bare) && !NEEDS_THOUGHT_RE.test(bare);
  });
}
