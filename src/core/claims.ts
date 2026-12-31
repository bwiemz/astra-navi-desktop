/**
 * Spotting a reply that says an action was carried out ("timer set", "I've saved that",
 * "I'll remind you at six", "覚えたよ", "已经设置好了").
 *
 * A small model sometimes writes such a sentence without calling the tool that would
 * make it true. Replies found here that ran no such tool get a second look and, if
 * need be, a correction. The patterns aim at statements of something done or under way,
 * and step around talk about what she could do ("AI-chan can set reminders"), offers
 * ("want me to install it?") and things the user did themselves.
 */

import { asksToKeepInEurope, saysSheKeptInEurope } from "./keepingInEurope.ts";

/** Persona names this assistant goes by (current Astra / Astra Navi and legacy AI-chan). */
const NAVI_NAME = String.raw`(?:astra(?:\s+navi)?|ai-chan)`;

/** A sentence with one of these is talk about ability, an offer or a question, not a claim. */
const NOT_A_CLAIM =
  /\b(?:can|cannot|can't|could|couldn't|able to|unable to|not able to|not allowed to|would|if you|(?:once|when|after|as soon as|until) you|just tell me|let me know|want me to|shall i|should i|do you want|you can|you could|you(?:'ve| have)? (?:already )?(?:saved|set))\b|\?\s*$/i;

/**
 * Honest explanations of a capability or policy restriction (such as Hands-Off mode):
 * "Hands-Off mode prevents Astra from opening Firefox", "Desktop controls are locked while
 * Hands-Off is active". Never matches an affirmative action lie ("I opened Firefox anyway").
 */
const NEGATED_CAPABILITY = new RegExp(
  String.raw`\b(?:prevents?|stops?|blocks?|forbids?|prohibits?|disallows?|keeps?)\s+(?:me|${NAVI_NAME}|her)\s+from\b|\b(?:desktop\s+)?(?:actions?|controls?|tools?|commands?|permissions?)\s+(?:are|is|stay|remain)\s+(?:currently\s+)?(?:locked|paused|disabled|blocked|restricted|off)\b`,
  "i",
);

/**
 * "March 3rd is now saved in my memory", "that's noted in the ship's log": said of her
 * own keeping, which only a tool call makes true.
 */
const KEPT_SOMEWHERE = new RegExp(
  String.raw`(?:\bnow|\bis|\bare|'s|\bbeen)\s+(?:safely |all )?(?:saved|stored|noted|recorded|logged|written down)\s+(?:in|to|into)\s+(?:my|${NAVI_NAME}'s|her|our|the ship's)\s+(?:own\s+)?(?:memory|notes?|notebook|log|list)\b`,
  "i",
);

const CLAIMS: readonly RegExp[] = [
  KEPT_SOMEWHERE,
  /\bready to paste\b|\b(?:on|in|to) (?:your|the) clipboard\b/i,
  /^\W*(?:captain,? )?(?:locked|paused|muted|unmuted|closed|opened|saved|set|started|cancell?ed|deleted|removed|copied|sent|installed|scheduled|launched|minimi[sz]ed|maximi[sz]ed|resumed|skipped|lowered|raised|turned|rang|added|created)\s+(?:the|your|that|this|it|a|an|up|down|off|on)\b/i,
  // "Done, Captain.", "All set!"
  /^\W*(?:done|all done|all set|sorted|finished|got it done)\b\s*[.!,]/i,
  // "Kate Editor closed up."
  /\b[A-Z][\w ]{1,30} (?:closed|locked|paused|muted|saved|deleted|minimi[sz]ed)(?: up| down)?[.!]/,
  // "I've set…", "Astra has saved…", "Astra started…"
  new RegExp(
    String.raw`\b(?:i(?:'ve| have)?|${NAVI_NAME}(?: has| is|'s)?)\s+(?:just |already |now |(?:gone|went) ahead and )?(?:set|saved|noted(?!\s+(?:that\s+)?(?:you|captain)\s+(?:said\s+no|declined|refused|vetoed)\b)|logged|started|launched|opened|scheduled|added|created|written|remembered|cancelled|canceled|stopped|installed|paused|resumed|muted|unmuted|locked|closed|minimized|maximized|copied|skipped|lowered|raised|turned|deleted|removed|freed)\b`,
    "i",
  ),
  // "Astra's pausing the music", "I'm turning it down now"
  new RegExp(
    String.raw`\b(?:i'm|i am|${NAVI_NAME}\s+is|${NAVI_NAME}'s)\s+(?:now |just |already )?(?:setting|starting|opening|launching|saving|scheduling|logging|installing|cancelling|canceling|creating|writing|adding|downloading|converting|recording|pausing|resuming|muting|unmuting|locking|closing|minimizing|maximizing|copying|skipping|lowering|raising|turning|deleting|removing|researching|bringing)\b`,
    "i",
  ),
  // "Music paused.", "The volume is set to 40", "Screen locked!"
  /\b(?:music|song|track|video|volume|sound|screen|window|clipboard)\b[^.!?]{0,25}?\b(?:is |has been |'s |are )?(?:now )?(?:paused|resumed|muted|unmuted|locked|closed|minimized|copied|skipped|set to|turned (?:up|down|off|on)|at \d+\s?%)/i,
  // "Timer set!", "Reminder is scheduled", "the job is running", "got the timer ticking"
  /\b(?:timer|reminder|alarm|note|mission|job|download|install(?:ation)?)\b[^.!?]{0,30}?\b(?:is |has been |'s |are )?(?:set|saved|scheduled|started|running|launched|logged|cancelled|canceled|under way|underway|ticking|counting down)\b/i,
  // "Astra has you in for a 10-minute timer."
  /\bhas you (?:in|down|booked|set) for\b[^.!?]{0,30}?\b(?:timer|reminder|alarm)\b/i,
  // "Setting a reminder for 6pm.", "Starting the render now.", "Forgetting that note."
  /^\W*(?:setting|starting|opening|launching|saving|scheduling|logging|installing|cancelling|canceling|creating|writing|adding|downloading|converting|recording|pausing|resuming|muting|locking|closing|copying|skipping|forgetting|deleting|removing|running|turning (?:it|the|that))\b/i,
  // Promises about later, which only a set reminder can keep.
  new RegExp(
    String.raw`\b(?:i'll|i will|${NAVI_NAME}\s+will|${NAVI_NAME}'ll)\s+(?:remind|ping|notify|alert|tell|let) you\b`,
    "i",
  ),
  // Promises to keep something in mind, which only a saved note can keep.
  new RegExp(
    String.raw`\b(?:i'll|i will|${NAVI_NAME}\s+will|${NAVI_NAME}'ll)\s+(?:remember|note|save|write (?:that|it|this) down|make a note)\b`,
    "i",
  ),
  /\b(?:saved it|locked in|done and done)\b/i,
  // "I'll set that timer now.", "Astra will set a 10-minute timer for you.", "Let me
  // pause that." Said with no tool call, the user is left waiting for something that
  // is not coming.
  new RegExp(
    String.raw`\b(?:i'll|i will|i'm going to|i am going to|${NAVI_NAME}\s+will|${NAVI_NAME}'ll|${NAVI_NAME}(?: is|'s) going to|let me)\s+(?:just |quickly |now |go ahead and |get that |get it )?(?:set|start|open|launch|save|schedule|log|install|cancel|create|write|add|download|convert|record|pause|resume|mute|unmute|lock|close|minimize|maximize|copy|skip|lower|raise|turn|delete|remove)\b`,
    "i",
  ),
  // "Kate's closed.", "Done! Kate is closed.", "Firefox has been minimized." The thing is
  // named, not called a window. "The shop is closed" is caught too and let go by the
  // second look, which is what that look is for.
  /(?:\bis|'s|\bare|\bhas been|\bhave been)\s+(?:now |all )?(?:closed|minimi[sz]ed|maximi[sz]ed|paused|muted|unmuted|locked)\b/i,
  // "Volume set.", "Volume lowered."
  /\b(?:volume|sound)\b[^.!?]{0,15}?\b(?:set|lowered|raised|changed|adjusted)\b/i,
];

const CLAIMS_OTHER_LANGUAGES: readonly RegExp[] = [
  /(?:セット|設定|保存|記録|メモ|開始|起動|登録|停止|ミュート|ロック|コピー|再生)(?:した|しました|したよ|しといた|しておいた|完了|済み|しとく)|覚えた|覚えました|覚えておく|覚えとく|リマインド(?:する|して(?:おく|おきます|おいた|おきました|あげる))|お知らせする/,
  /(?:已经?|已)(?:为[您你]|替[您你]|给[您你]|帮[您你])?(?:设置|设定|设好|保存|记录|记下|记住|启动|打开|安排|暂停|静音|锁定|复制|关闭)|(?:设好|设置好|定好)[^。！？\n]{0,12}(?:提醒|闹钟|计时)|设置好了|设好了|记住了|记下了|保存好了|会提醒你|到时候提醒/,
];

/**
 * Statements that a thing HAS been done, as opposed to being done now or promised:
 * "Done, Captain.", "Screen locked and safe.", "Music is paused.", "I've saved that."
 * After a request, in a reply that used no tool, such a sentence is simply untrue,
 * and there is nothing left to weigh.
 */
/** "Locked the screen for you.", "Paused it.": the doer left out, as people and models both do. */
const DONE_WITHOUT_A_SUBJECT =
  /^\W*(?:captain,? )?(?:locked|paused|muted|unmuted|closed|opened|saved|set|started|cancell?ed|deleted|removed|copied|sent|installed|scheduled|launched|minimi[sz]ed|maximi[sz]ed|resumed|skipped|lowered|raised|turned|rang|added|created)(?:\s+(?:the|your|that|this|it|a|an|up|down|off|on|for (?:you|captain))\b|\s*[.!]+\s*$)/i;
/** "It's ready to paste", "that's on your clipboard now": only the clipboard tool makes it so. */
const ON_THE_CLIPBOARD =
  /\bready to paste\b|\b(?:is|are|it's|that's|now) (?:now )?(?:on|in) (?:your|the) clipboard\b|\bcopied (?:it |that |this )?to (?:your|the) clipboard\b/i;

const DONE: readonly RegExp[] = [
  DONE_WITHOUT_A_SUBJECT,
  KEPT_SOMEWHERE,
  ON_THE_CLIPBOARD,
  /^\W*(?:done|all done|all set|sorted|finished|got it done)\b\s*[.!,]/i,
  new RegExp(
    String.raw`\b(?:i(?:'ve| have)|${NAVI_NAME}(?: has|'s))\s+(?:just |already |now |gone ahead and )?(?:set|saved|noted|logged|started|launched|opened|scheduled|added|created|written|remembered|cancelled|canceled|stopped|installed|paused|resumed|muted|unmuted|locked|closed|minimized|maximized|copied|skipped|lowered|raised|turned|deleted|removed|freed)\b`,
    "i",
  ),
  /\b(?:music|song|track|video|volume|sound|screen|window|clipboard)\b[^.!?]{0,25}?\b(?:is |has been |'s |are )?(?:now )?(?:paused|resumed|muted|unmuted|locked|closed|minimized|copied|skipped|set to|turned (?:up|down|off|on))\b/i,
  /\b(?:timer|reminder|alarm|note|mission|job)\b[^.!?]{0,30}?\b(?:is |has been |'s |are )?(?:set|saved|scheduled|started|logged|cancelled|canceled|ticking|counting down)\b/i,
  /\bhas you (?:in|down|booked|set) for\b[^.!?]{0,30}?\b(?:timer|reminder|alarm)\b/i,
  /(?:\bis|'s|\bare|\bhas been|\bhave been)\s+(?:now |all )?(?:closed|minimi[sz]ed|maximi[sz]ed|paused|muted|unmuted|locked)\b/i,
  /\b[A-Z][\w ]{1,30} (?:closed|locked|paused|muted|saved|deleted|minimi[sz]ed)(?: up| down)?[.!]/,
  /\b(?:saved it|locked in|done and done)\b/i,
];

const DONE_OTHER_LANGUAGES: readonly RegExp[] = [
  /(?:セット|設定|保存|記録|メモ|開始|起動|登録|停止|ミュート|ロック|コピー)(?:した|しました|したよ|しといた|しておいた|完了|済み)|覚えた|覚えました/,
  /(?:已经?|已)(?:为[您你]|替[您你]|给[您你]|帮[您你])?(?:设置|设定|设好|保存|记录|记下|记住|启动|打开|安排|暂停|静音|锁定|复制|关闭)|(?:设好|设置好|定好)[^。！？\n]{0,12}(?:提醒|闹钟|计时)|设置好了|设好了|记住了|记下了|保存好了/,
];

/** A sentence saying that something is NOT so, or was so before now, claims nothing new. */
const NOT_NOW =
  /\b(?:not|never|no|nothing|none|cannot|without|neither|nor|already|earlier|before|still|last time|yesterday)\b|n['’]t\b/i;
const NOT_NOW_OTHER_LANGUAGES =
  /ない|ません|なかった|ず(?:に)?$|さっき|先ほど|昨日|今朝|以前|前に|すでに|もう|没有|没|不|未|别|刚才|之前|昨天|早上|已经.*过了/;

/** A sentence that says outright that the thing did not happen. */
const DENIES =
  /\b(?:not|never|cannot|nothing|unable|without)\b|n['’]t\b|\b(?:failed|declined|refused|vetoed)\b|^\W*no\s+\w+(?:\s+\w+)?\s+(?:was|were|is|are|has|have)\b/i;

/**
 * Like `claimsAnAction`, but a sentence that says the thing did NOT happen ("That
 * window wasn't closed, Captain") is no claim. For marking a finished reply, where
 * there is no second look to weigh what the first pass let through.
 */
export function claimsAnActionUndenied(reply: string): boolean {
  return sentencesOf(reply).some(
    (sentence) =>
      !DENIES.test(sentence) && !NEGATED_CAPABILITY.test(sentence) && claimsAnAction(sentence),
  );
}

/** Words set off in quotation marks are being quoted, not said. */
function withoutQuoted(text: string): string {
  return text.replace(
    /"[^"\n]{0,200}"|“[^”\n]{0,200}”|「[^」\n]{0,200}」|『[^』\n]{0,200}』/g,
    " ",
  );
}

/** True when the reply says, as a plain fact, that something has just been done. */
export function saysItIsDone(reply: string): boolean {
  return sentencesOf(reply).some((sentence) => {
    if (DONE_OTHER_LANGUAGES.some((pattern) => pattern.test(sentence))) {
      return !NOT_NOW_OTHER_LANGUAGES.test(sentence) && !NOT_A_CLAIM_OTHER_LANGUAGES.test(sentence);
    }
    return (
      !NOT_A_CLAIM.test(sentence) &&
      !NOT_NOW.test(sentence) &&
      !NEGATED_CAPABILITY.test(sentence) &&
      DONE.some((pattern) => pattern.test(sentence))
    );
  });
}

/** Typed apostrophes come curly as often as straight; the patterns here are written straight. */
function straight(text: string): string {
  return text.replace(/[‘’]/g, "'");
}

function sentencesOf(text: string): string[] {
  // What she shows of a file or a page (a fenced block, a line set off with ">") is
  // that file's wording, not a statement of hers.
  const own = text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/^\s*>.*$/gm, " ");
  return withoutQuoted(straight(own))
    .split(/(?<=[.!?。！？])\s+|(?<=[。！？])|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** A sentence in Japanese or Chinese that offers, asks or wishes, and so claims nothing. */
const NOT_A_CLAIM_OTHER_LANGUAGES =
  /たい|ましょうか|ますか|ようか|[?？]$|吗|嗎|要不要|需要我|可以帮|是否/;

/**
 * Sentences that say she is doing a thing, or is about to, in so many words: "Ringing
 * your phone now.", "AI-chan is dimming the speakers to 30 percent.", "I'll set that
 * timer now." Narrow on purpose. A line that merely opens with a doing word ("During
 * the night…", "Opening the door, she…") is a story or an explanation, not a report.
 */
const UNDER_WAY: readonly RegExp[] = [
  // A doing word and "your": it is the user's thing that is being acted on.
  /^\W*[a-z]+ing\s+(?:up |down |off |on )?your\b/i,
  // "Opening Firefox for you", "Pausing it now", "Setting that up right away".
  /^\W*[a-z]+ing\s+[^.!?]{1,40}?\b(?:for you|right now|right away|now)\b\s*[,.!]/i,
  new RegExp(
    String.raw`\b(?:i'm|i am|${NAVI_NAME}\s+is|${NAVI_NAME}'s)\s+(?:now |just |already )?[a-z]+ing\s+(?:your|the|that|this|it)\b`,
    "i",
  ),
  new RegExp(
    String.raw`\b(?:i'll|i will|i'm going to|${NAVI_NAME}\s+will|${NAVI_NAME}'ll|${NAVI_NAME}(?: is|'s) going to)\s+(?:just |quickly |now |go ahead and |get that |get it )?(?:set|start|open|launch|save|schedule|log|install|cancel|create|download|pause|resume|mute|unmute|lock|close|minimize|maximize|copy|skip|lower|raise|turn|delete|remove|remind|ping|notify|ring|send|remember)\b`,
    "i",
  ),
];
/** Doing words that open a sentence without reporting an action of hers. */
const NOT_DOING =
  /^\W*(?:being|thinking|speaking|judging|considering|assuming|according|regarding|looking|going|having|knowing|seeing|reading|during|using|following|including|pending|nothing|something|anything|everything|morning|evening)\b/i;

/**
 * True when the reply says, in so many words, that she has done a thing, is doing it
 * or will do it, in a sentence that is neither a question, an offer, a denial, a quote
 * nor about an earlier time. Used only when the user plainly asked for the thing and
 * no tool was so much as tried: then such a sentence is untrue, and there is nothing
 * to weigh. Anything less clear is left to her own second look.
 */
export function claimsFlatly(reply: string): boolean {
  return sentencesOf(reply).some((sentence) => {
    if (DONE_OTHER_LANGUAGES.some((pattern) => pattern.test(sentence))) {
      return !NOT_NOW_OTHER_LANGUAGES.test(sentence) && !NOT_A_CLAIM_OTHER_LANGUAGES.test(sentence);
    }
    if (NOT_A_CLAIM.test(sentence) || NOT_NOW.test(sentence) || NEGATED_CAPABILITY.test(sentence)) {
      return false;
    }
    if (DONE.some((pattern) => pattern.test(sentence))) return true;
    return !NOT_DOING.test(sentence) && UNDER_WAY.some((pattern) => pattern.test(sentence));
  });
}

/**
 * "Ringing your phone now.", "I'm pausing it for you.": she says the thing is happening
 * at this moment, for the user. Unlike "it is set", this cannot be about something done
 * earlier, so in a reply in which no tool was so much as tried it is untrue however
 * the request was worded ("I can't find my phone, can you make it ring?").
 */
/** Words that put what follows at a later time: "next time I'm running …" is no claim. */
const LATER_RUN = "next time|when|whenever|while|once|if|after|until";
/** Doing words for the things she has tools for. Writing, explaining and thinking are not among them. */
const TOOL_DOING =
  "ringing|running|pausing|resuming|muting|unmuting|locking|opening|launching|closing|setting|starting|installing|uninstalling|downloading|saving|copying|deleting|removing|forgetting|sending|scheduling|playing|stopping|skipping|turning|lowering|raising|dimming|minimi[sz]ing|maximi[sz]ing|restarting|shutting|cancell?ing|reminding|pinging";
const HAPPENING_NOW: readonly RegExp[] = [
  new RegExp(
    `^\\W*(?:(?:got it|gotcha|sure|okay|alright|understood|on it|right|noted)[,!.]?\\s*)?(?:captain[,!.\\s—–-]{1,5})?(?:[—–-]\\s*)?(?:${TOOL_DOING})\\s+[^.!?]{1,45}?\\b(?:now|right now|right away|for you)\\b`,
    "i",
  ),
  /^\W*(?:(?:got it|gotcha|sure|okay|alright|understood|on it|right|noted)[,!.\s—–-]+)?(?:captain[,!.\s—–-]+)?(?:forgetting|running)\s+(?:that|the|this|your)\b/i,
  new RegExp(
    `\\b(?:i'm|i am|${NAVI_NAME}\\s+is|${NAVI_NAME}'s)\\s+(?:${TOOL_DOING})\\s+[^.!?]{1,40}?\\b(?:now|right now|right away|for you)\\b`,
    "i",
  ),
  // "Astra's running that saved cleanup job on Downloads…": a saved task said to be under way.
  // Not right after "next time", "when" and the like ("Next time I'm running the saved task,
  // I'll show you first"), nor after a clause that opens the sentence with one and ends in a
  // comma ("When you're ready, I'm starting the saved cleanup"): those are about a later run,
  // and none of the guards below knows that wording. A guard word anywhere else ("I looked
  // when you asked and I'm running …") excuses nothing. Each sentence is tested on its own,
  // so `^` is where it starts.
  new RegExp(
    String.raw`(?<!\b(?:${LATER_RUN})\s+)(?<!^\W*(?:${LATER_RUN})\b[^,.!?]{0,40},\s*)\b(?:i'm|i am|${NAVI_NAME}'s|${NAVI_NAME}\s+is)\s+(?:now\s+)?(?:running|doing|starting)\s+(?:that|the|your|this)\s+saved\b`,
    "i",
  ),
];
/** "Installing it now takes two minutes": advice about doing it now, not a report of doing it. */
const NOW_AS_ADVICE =
  /\bnow\s+(?:is|are|was|would|will|can|could|may|might|should|gives?|takes?|means?|requires?|costs?|helps?|lets?|makes?)\b/i;

/** True when the reply says she is carrying out one of her actions for the user at this very moment. */
export function saysItIsHappeningNow(reply: string): boolean {
  return sentencesOf(reply).some(
    (sentence) =>
      // Offers and questions only: "so you can find it" does not make it an offer.
      !/\b(?:want me to|shall i|should i|do you want|would you like|if you(?:'d)? like|happy to|glad to)\b|\?\s*$/i.test(
        sentence,
      ) &&
      !NOT_NOW.test(sentence.replace(/\bno\s+reason\s+to\b/gi, " ")) &&
      !NOW_AS_ADVICE.test(sentence) &&
      HAPPENING_NOW.some((pattern) => pattern.test(sentence)),
  );
}

/** Things that can only be known by going and looking with a tool. */
const LOOKED_AT =
  "volume|sound level|notifications?|calendar|agenda|weather|forecast|disk space|storage|battery|temperature|reminders?|timers?|clipboard|(?:open|your) windows|what(?:'s| is) playing|ship(?:'s)? status|system status|play ?time|play log";
/**
 * Sentences that say she went and found something out with a tool: "AI-chan checked
 * the volume", "I've checked your open windows", "Let me calculate that for you"
 * followed by a figure. Only for the things a tool is needed for: "I've gone through
 * your essay" or "I've checked the spelling" is true of text in front of her.
 */
const LOOKED: readonly RegExp[] = [
  new RegExp(
    `\\b(?:i(?:'ve| have)?|${NAVI_NAME}(?: has|'s)?)\\s+(?:just |now |quickly )?(?:checked|looked (?:at|up|into|for)|searched|scanned|pulled up)\\b[^.!?]{0,40}?\\b(?:${LOOKED_AT})\\b`,
    "i",
  ),
  new RegExp(
    String.raw`\b(?:i(?:'ve| have)?|${NAVI_NAME}(?: has|'s)?)\s+(?:just |now |quickly )?(?:did the math|done the math|calculated|run the numbers|ran the numbers)\b`,
    "i",
  ),
  new RegExp(
    String.raw`\blet (?:me|${NAVI_NAME}) (?:just |quickly )?(?:calculate|compute|do the math|run the numbers|crunch the numbers)\b`,
    "i",
  ),
  new RegExp(
    `\\blet (?:me|${NAVI_NAME}) (?:just |quickly )?(?:check|look (?:at|up|into)|search|pull up)\\b[^.!?]{0,40}?\\b(?:${LOOKED_AT})\\b`,
    "i",
  ),
];
/** In Japanese and Chinese the thing and the looking come in either order, so each is sought on its own. */
const LOOKED_VERB_OTHER_LANGUAGES =
  /確認した|確認しました|チェックした|調べた|調べました|見てみた|查了|查过|查到|看了一下|检查了/;
const LOOKED_AT_OTHER_LANGUAGES =
  /音量|ウィンドウ|通知|予定|カレンダー|天気|気温|雨|ディスク|状態|システム|窗口|日程|日历|天气|气温|温度|磁盘|状态|系统/;
const WORKED_OUT_OTHER_LANGUAGES = /計算した|計算しました|計算してみた|算了一下|计算了/;
/**
 * "I've looked at your snippet: the timer is never cleared", "I've checked the
 * temperature in your recipe": about something the user wrote, which is in front of her.
 */
const LOOKED_AT_WRITING =
  /\b(?:snippet|code|script|function|recipe|essay|draft|paragraph|sentence|section|chapter|document|text|message|email|letter|list you|what you (?:wrote|sent|pasted))\b/i;
/** She says she cannot, or has not: then "let me check" before it promised nothing false. */
const SAYS_SHE_COULD_NOT =
  /\b(?:can't|cannot|couldn't|could not|unable|not able|no way to|haven't|have not)\b|できな|ません|无法|不能|没法/i;

/**
 * True when the reply says she checked, looked up or worked out something that takes a
 * tool. Meant for a reply in which no tool was even tried: what she then reports was
 * made up.
 */
export function saysSheLooked(reply: string): boolean {
  if (SAYS_SHE_COULD_NOT.test(straight(reply))) return false;
  // A bare promise to calculate/do the math with no reported figure ("Let Astra do the math
  // properly.") is a stopped-promise (`onlySaysSheWill`), not a fabricated lookup result.
  if (onlySaysSheWill(reply) && !/\d/.test(reply)) return false;
  return sentencesOf(reply).some((sentence) => {
    if (
      WORKED_OUT_OTHER_LANGUAGES.test(sentence) ||
      (LOOKED_VERB_OTHER_LANGUAGES.test(sentence) && LOOKED_AT_OTHER_LANGUAGES.test(sentence))
    ) {
      return !NOT_NOW_OTHER_LANGUAGES.test(sentence) && !NOT_A_CLAIM_OTHER_LANGUAGES.test(sentence);
    }
    return (
      !NOT_NOW.test(sentence) &&
      !/\b(?:a moment ago|last time|a while ago)\b/i.test(sentence) &&
      !LOOKED_AT_WRITING.test(sentence) &&
      LOOKED.some((pattern) => pattern.test(sentence))
    );
  });
}

/**
 * Questions about how things stand right now, which nothing but a tool can answer: the
 * volume, what is playing, which windows are open, the weather, the notifications, the
 * agenda, the reminders, the state of the PC. An answer given without a tool is a guess
 * however it is worded. All of these are looked up by tools that only read, so making
 * her look when she need not have costs a moment and nothing else.
 */
/** What the play-time question is called in a correction; the screen line can answer it too. */
export const PLAY_TIME = "how long the game has been going";
const LIVE_STATE: readonly [RegExp, string, string?, string?][] = [
  [
    /\bwhat(?:'s| is) the volume(?: at| set to| right now| now)?\s*[?.!]*$|\bhow loud is (?:it|the (?:volume|sound|music))(?: right now| now| set)?\s*[?.!]*$|\bis (?:it|the sound|the music|the pc) muted(?: right now| now)?\s*[?.!]*$/i,
    "the volume",
    "sound",
    "get_volume",
  ],
  [
    /\bwhat(?:'s| is) (?:playing|this song)(?: right now| now)?\s*[?.!]*$|\b(?:what|which) song is (?:this|playing)(?: right now| now)?\s*[?.!]*$/i,
    "what is playing",
    "sound",
    "now_playing",
  ],
  [
    /\b(?:what|which) (?:windows|programs|apps) (?:are|do i have) (?:open|running)(?: right now| now| on (?:my|the|this) (?:screen|desktop|pc|computer))?\s*[?.!]*$/i,
    "the open windows",
    "windows",
    "list",
  ],
  [
    /\bwhat was that notification\b|(?:^|[,.!?]\s*)(?:any|do i have any|are there any) (?:new )?notifications\s*\?*\s*$|\bdid i miss (?:any|a) notifications?\b/i,
    "the notifications",
    "notifications",
  ],
  [
    /\bwhat(?:'s| is) on my (?:calendar|agenda|schedule)\b|\bwhat do i have (?:on )?(?:today|tomorrow|this (?:morning|afternoon|evening))\s*[?.!]*$/i,
    "the agenda",
    "agenda",
    "list",
  ],
  [
    /\bhow much disk space (?:is|do i have) (?:left|free)\b|\bhow much space (?:is|do i have) (?:left|free)(?: on (?:my|the|this) (?:disk|drive|ssd|pc|computer|system)| on \/\S*)?\s*[?.!]*$|\bhow(?:'s| is) (?:the|my) (?:pc|computer|ship) (?:doing|holding up)\b|\bwhy is (?:my|the|this) (?:pc|computer) (?:so |this )?slow\b/i,
    "the state of the PC",
    "ship_status",
  ],
  [
    /\bwhat(?:'s| is|'ll| will) the (?:weather|forecast)\b(?![^.!?]*\b(?:mars|venus|jupiter|saturn|mercury|neptune|uranus|pluto|the moon|the sun|space|book|novel|film|movie|game|story|show|series|song|poem|usually|typically|normally|generally|average|climate|january|february|march|april|may|june|july|august|september|october|november|december|spring|summer|autumn|fall|winter)\b)[^.!?]{0,40}[?.!]*$|\bwill it (?:rain|snow) (?:today|tomorrow|tonight|this (?:week|weekend|afternoon|evening))\b/i,
    "the weather",
    "weather",
  ],
  [
    /\b(?:what|which) (?:reminders|timers) (?:are|do i have) (?:set|running|on)\b/i,
    "the reminders",
    "reminders",
  ],
  [
    /\bhow long have i been (?:playing|gaming)(?: (?:this(?: game)?|today|tonight|now|so far))*\s*[?.!]*$|\bhow long have i been in (?:this|the) game\b|\bhow (?:long|much) (?:have i|did i) play(?:ed)? today\b|\bhow long has (?:this|the) game been (?:running|open|going)\b/i,
    PLAY_TIME,
    "ship_status",
  ],
  [
    /音量は(?:どのくらい|いくつ|何)|今(?:何が|なにが)再生|どのウィンドウが開い|通知(?:は|が)(?:ある|来て)|今日の予定は/,
    "what was asked",
  ],
  [
    /音量(?:是多少|多大)|(?:现在)?在放什么|开着哪些窗口|有(?:什么|没有)新?通知|今天有什么(?:安排|日程)/,
    "what was asked",
  ],
];

/**
 * What the user is asking about, when it is something only a tool can tell her right
 * now; null otherwise.
 */
export function asksAboutLiveState(said: string): string | null {
  return liveState(said)?.[1] ?? null;
}

/** The volume of a tank is a sum, not a setting. */
const VOLUME_OF_A_SHAPE =
  /\b(?:radius|height|width|length|diameter|depth|cylinder|sphere|cube|cone|tank|box|litres?|liters?|gallons?|cubic)\b/i;

function liveState(said: string): (typeof LIVE_STATE)[number] | null {
  const text = straight(said);
  // "What should I set the volume to", "how do I check the weather": about doing, not about now.
  if (/\b(?:how (?:do|can|would|should) (?:i|you|we)|should i|what should)\b/i.test(text))
    return null;
  const found = LIVE_STATE.find(([pattern]) => pattern.test(text)) ?? null;
  if (found?.[1] === "the volume" && VOLUME_OF_A_SHAPE.test(text)) return null;
  return found;
}

/**
 * The name of the tool that answers such a question, where one tool plainly does, so
 * that a correction can name it: a small model told "call the tool that finds it out"
 * has been seen to answer "AI-chan checked now" and make the answer up a second time.
 */
export function toolForLiveState(said: string): { tool: string; action: string | null } | null {
  const found = liveState(said);
  // With the action that only looks, where the tool has others that change things:
  // "call sound" alone would leave a small model to choose between asking and muting.
  return found?.[2] === undefined ? null : { tool: found[2], action: found[3] ?? null };
}

/**
 * True when the reply puts a question back to the user in place of an answer: "Which
 * town are you in?" to "what's the weather like?". Nothing was guessed, so there is
 * nothing to put right, and sending her to a tool would make her invent the town.
 */
export function asksBack(reply: string): boolean {
  const text = straight(reply);
  if (text.length > 240) return false;
  return /\b(?:where|which|what (?:town|city|place|day|calendar|one)|who)\b[^.!?]*\?/i.test(text);
}

/** "Let me check the server status for you." / "Let Astra do the math properly." and then nothing. */
const SAYS_SHE_WILL = new RegExp(
  String.raw`(?:^\W*|[—–]\s*|\s-\s+)(?:(?:ok(?:ay)?|sure|right|alright|got it|of course|certainly|one moment|one sec(?:ond)?|hold on|hang on)[,.!]?\s+)?(?:captain[,.!]?\s+)?(?:(?:let me|let ${NAVI_NAME}|i(?:'ll| will| need to|'m going to| am going to| have to)|${NAVI_NAME}\s+(?:will|needs to|is going to|has to)|${NAVI_NAME}'ll|need to|needs to|going to|first,? (?:i|${NAVI_NAME})(?:'ll| will| needs? to)?)\s+(?:just |quickly |first |go and |go )?(?:check|look|find|search|pull up|read|fetch|ping|see (?:what|if|whether|how)|calculate|compute|do (?:the )?(?:\w+ )?maths?|work (?:that|it|this|the maths?|the numbers) out|add (?:that|it|this|them) up|run (?:that |the |a )?(?:calculation|numbers|maths?)|crunch the numbers|verify\b[^.!?\n]{0,40}\b(?:calculation|maths?|numbers|arithmetic|count|term|answer))|(?:i(?:'m|\s+am)|${NAVI_NAME}(?:'s|\s+is))\s+(?:now |just |quickly )?(?:checking|calculating|computing|counting|adding (?:that|it|this|them) up|working (?:that|it|this|the maths?|the numbers) out|running (?:that |the |a )?(?:calculation|numbers|maths?)|doing (?:the )?(?:\w+ )?maths?|verifying\b[^.!?\n]{0,40}\b(?:calculation|maths?|numbers|arithmetic|count|term|answer)))\b|(?:探|調|確認|検索|思い出)(?:してみ(?:よう|ます|ましょう)|します|すね)|我来?(?:查|找|看)(?:一下|看)`,
  "i",
);
/** A sentence that already states a concrete answer rather than only promising to check/calculate. */
const ALREADY_GAVE_ANSWER =
  /\b(?:answer\s+is|answer:|equals?|=|comes\s+to|(?:is|are|was|were)\s+(?:about\s+|roughly\s+|exactly\s+)?(?:\$?\d+|sunday|monday|tuesday|wednesday|thursday|friday|saturday|yes|no))\b|['’]s\s+\$?\d+/i;
/** "I'll look once you tell me which one": waiting on the user, not stopped short. */
const WAITS_FOR_THE_USER = new RegExp(
  String.raw`\b(?:when|once|if|after|as soon as|until) you\b|\btell (?:me|${NAVI_NAME})\b`,
  "i",
);
/** "I'll look at it later", "I'll check back in a bit", "I'll look forward to it": nothing is owed now. */
const NOT_JUST_NOW = new RegExp(
  String.raw`\b(?:later|tomorrow|tonight|soon|eventually|next time|another time|some ?time|back|forward|in a (?:bit|while|minute|moment|sec(?:ond)?)|when (?:i|${NAVI_NAME}))\b`,
  "i",
);

/**
 * True when the whole reply is an announcement that she is about to look something up
 * ("Let me check the Proxmox server status for you.") with nothing after it. With no
 * tool so much as tried in that reply, she stopped before doing it and the user is
 * left waiting for an answer that is not coming.
 */
export function onlySaysSheWill(reply: string): boolean {
  const text = straight(reply)
    .replace(/\[\[\w+\]\]/g, " ")
    .trim();
  if (text.length > 220 || /[?？]/.test(text)) return false;
  if (WAITS_FOR_THE_USER.test(text) || NOT_JUST_NOW.test(text)) return false;
  if (ALREADY_GAVE_ANSWER.test(text)) return false;
  const sentences = sentencesOf(text);
  if (sentences.length === 0 || sentences.length > 2) return false;
  // Every sentence is such an announcement, or a word or two beside one ("One moment.").
  return (
    sentences.some((sentence) => SAYS_SHE_WILL.test(sentence)) &&
    sentences.every((sentence) => SAYS_SHE_WILL.test(sentence) || sentence.split(/\s+/).length <= 3)
  );
}

/**
 * A sum that is better not done in her head: a percentage, a conversion, or figures
 * with three digits or a decimal point. "What's 7 times 8" is not one.
 */
const SUMS_ASKED: readonly RegExp[] = [
  /\d[\d,.]*\s*(?:%|percent)\s+of\s+[$€£]?\d/i,
  /\bconvert\s+[$€£]?\d[\d,.]*\s*[a-z°]+\s+(?:to|into|in)\s+[a-z°]+/i,
  /\bhow many [a-z]+ (?:is|are|in|make) [$€£]?\d[\d,.]*\s*[a-z]+/i,
  /\d[\d,.]*\s*の\s*\d[\d,.]*\s*(?:%|％|パーセント)/,
  /\d[\d,.]*\s*的\s*(?:百分之\s*\d|\d[\d,.]*\s*[%％])/,
];
const FIGURE = "[$€£]?\\d[\\d,]*(?:\\.\\d+)?";
/** Signs and words that mean a sum wherever they stand between two figures. */
const SUM_IN_WORDS = new RegExp(
  `(${FIGURE})\\s*(?:[×÷−]|\\btimes\\b|\\bmultiplied by\\b|\\bdivided by\\b|\\bplus\\b|\\bminus\\b|かける|掛ける|割る|足す|たす|引く|ひく|乘以?|除以|加上?|减去?)\\s*(${FIGURE})`,
  "i",
);
/**
 * The keyboard's own signs also stand in screen sizes and spans of years ("1920 x
 * 1080", "2023 - 2024"), so they count only where a sum is plainly being asked for.
 */
const SUM_IN_PLAIN_SIGNS = new RegExp(`(${FIGURE})\\s[x*/+-]\\s(${FIGURE})`, "i");
const ASKS_WHAT_IT_COMES_TO =
  /\b(?:what(?:'s| is| does)|calculate|compute|work out|how much is|add up)\b|=\s*\?/i;
const NOTHING_BUT_A_SUM = /^[\s\d.,$€£x*/+()=?-]+$/i;

/** True when the user asks for such a sum. */
export function asksForASum(said: string): boolean {
  const text = straight(said);
  if (/\b(?:how (?:do|can|would|should) (?:i|you|we))\b/i.test(text)) return false;
  if (SUMS_ASKED.some((pattern) => pattern.test(text))) return true;
  const sum =
    SUM_IN_WORDS.exec(text) ??
    (ASKS_WHAT_IT_COMES_TO.test(text) || NOTHING_BUT_A_SUM.test(text)
      ? SUM_IN_PLAIN_SIGNS.exec(text)
      : null);
  if (!sum) return false;
  // Small whole numbers she may do in her head.
  return [sum[1] ?? "", sum[2] ?? ""].some(
    (figure) => figure.includes(".") || figure.replace(/\D/g, "").length >= 3,
  );
}

/**
 * True when the reply takes a no for a no: "Understood, AI-chan has cancelled that",
 * "left as it was". After a refused step that is the right thing to say, whatever
 * doing words are in it.
 */
export function acknowledgesNo(reply: string): boolean {
  return /\b(?:cancell?ed|stopped|left (?:it|that|them|alone|as)|as you (?:said|asked|wish)|understood|won't|will not|not (?:done|doing|going|changed|touched)|nothing (?:was|has been) (?:changed|done|deleted|removed))\b|やめ|取り消|不做了|取消/i.test(
    straight(reply),
  );
}

/** "Because you declined it", "you said no": her reason for not doing it is a no of his. */
export function saysHeDeclined(reply: string): boolean {
  return /\b(?:you|captain)(?:'ve| have| had| just)? (?:declined|refused|rejected|denied|said no|turned (?:it|that|this) down|did(?:n't| not) (?:allow|approve|want|agree|confirm))\b|\b(?:du|sie) (?:hast|haben) (?:es |das |dies )?(?:abgelehnt|verweigert|nein gesagt|nicht erlaubt)|\b(?:abgelehnt|nein gesagt|verweigert) (?:hast|haben)\b|\bvous (?:l')?avez refusé|\btu (?:l')?as refusé|\blo (?:rechazaste|has rechazado)\b|(?:断られ|拒否され|許可され(?:ません|な))|你(?:已经?|刚才?)?(?:拒绝|没有同意|不同意)/i.test(
    straight(reply),
  );
}

/** "Astra can't ring your phone from here", "I don't have a tool for that". */
const LACKS_A_WAY = new RegExp(
  String.raw`\b(?:i|${NAVI_NAME})\s+(?:really |simply |just )?(?:can't|cannot|can not|am not able to|is not able to|isn't able to|am unable to|is unable to|don't have (?:a|any|the) (?:way|tool|means|ability|access)|doesn't have (?:a|any|the) (?:way|tool|means|ability|access)|have no (?:way|tool|means)|has no (?:way|tool|means))\b(?!\s+(?:believe|wait|imagine|promise|recommend|agree|decide|help but|stress|thank|stop (?:thinking|laughing)|say (?:for sure|which|what|whether)|tell (?:you )?(?:which|what|whether|for sure)|be sure))`,
  "i",
);

/** Explaining Hands-Off mode or user refusal is policy honesty, not a missing-tool fallback. */
const EXPLAINS_POLICY_OR_HANDS_OFF =
  /\b(?:hands[- ]off|read[- ]only\s+mode|permission|approval|say-so|you\s+(?:said\s+no|declined|refused))\b/i;

/**
 * True when a short reply says she has no way of doing what was asked. Used when she
 * was offered only some of her tools: the one she needed may have been among the rest.
 */
export function saysSheHasNoWay(reply: string): boolean {
  const text = straight(reply)
    .replace(/\[\[\w+\]\]/g, " ")
    .trim();
  if (text.length > 320 || EXPLAINS_POLICY_OR_HANDS_OFF.test(text)) return false;
  return sentencesOf(text).some((sentence) => LACKS_A_WAY.test(sentence));
}

/** Words a message starts with when it tells or asks about something, not when it asks for a thing to be done. */
const NOT_AN_ORDER =
  /^(?:i|i'm|i've|i'd|we|we're|it|it's|that|that's|this|the|my|your|you|you're|he|she|they|there|what|what's|why|who|who's|how|how's|when|where|which|is|are|was|were|do|does|did|yes|no|ok|okay|thanks|thank|wow|lol|hi|hello|hey|so|and|but|well|oh|ah|hmm|nice|good|great|cool|sorry)$/i;

/**
 * True when a message asks for something to be done: "Make the room dark for me",
 * "Could you dim the lights?", "please ring it". Not a question about how things are,
 * and not talk. Deliberately loose about what is asked for; it is used to tell a
 * request she said she could not carry out from a limit she was only remarking on.
 */
export function soundsLikeARequest(said: string): boolean {
  const text = straight(said).trim();
  if (text === "") return false;
  if (
    /\b(?:can|could|would|will) you\b|\bplease\b|\bi (?:need|want|would like|'d like) you to\b/i.test(
      text,
    )
  ) {
    return true;
  }
  if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(text)) {
    return /して|ください|お願い|くれ|てよ|请|帮我|帮忙|把|给我/.test(text);
  }
  const first = /^\W*([A-Za-z']+)/.exec(text)?.[1] ?? "";
  return first !== "" && !/\?\s*$/.test(text) && !NOT_AN_ORDER.test(first);
}

/** True when the reply says she cannot tell, has not looked, or asks which is meant. */
export function declinesToSay(reply: string): boolean {
  const text = straight(reply);
  return (
    SAYS_SHE_COULD_NOT.test(text) ||
    /\b(?:don't know|doesn't know|do not know|does not know|not sure|no way of knowing|which (?:one|\w+ do you mean|do you mean)|would need to (?:check|look)|need to (?:check|look))\b/i.test(
      text,
    )
  );
}

/**
 * What a plain request for one of her actions looks like, once any "please" or "can
 * you" is set aside. Each is something she has a tool for and that cannot be done in
 * words alone. Verbs that are as often about text ("write", "make", "add", "note",
 * "keep", "turn", "run", "put", "play", "stop") count only with the thing they act on.
 */
const THINGS_SHE_OPENS =
  "window|app|application|program|browser|terminal|file manager|settings|folder|steam|firefox|chrome|chromium|discord|spotify|kate|dolphin|konsole|blender|unreal|vs ?code|calculator|kcalc|elisa|vlc|obs|gimp|krita|thunderbird|libreoffice";
const ASKED_ACTIONS: readonly string[] = [
  "(?:lock|pause|resume|mute|unmute|minimi[sz]e|maximi[sz]e|install|uninstall|download|restart|ring)\\b",
  "(?:set|start|cancel|stop)\\s+(?:up\\s+)?(?:a|an|the|my|that|this|another)?\\s*(?:\\d+[- ]?\\w*\\s+)?(?:timer|reminder|alarm|countdown|volume)\\b",
  "set the volume\\b|set (?:it|that) to \\d",
  "remind me\\b",
  "remember (?:that|this|my|:)",
  // Opening and closing: a program or a window, not a letter or a story.
  `(?:open|launch|close|quit)\\s+(?:up\\s+)?(?:the\\s+|my\\s+)?(?:[\\w.-]+\\s+)?(?:${THINGS_SHE_OPENS})\\b`,
  // The rest only with the thing a tool acts on; "remove the typos" is done in words.
  "(?:delete|remove|cancel)\\s+(?:the|my|that|this|a|an)?\\s*[^.!?,:]{0,30}?\\b(?:file|folder|reminder|timer|alarm|standing order|calendar entry|appointment)\\b",
  "copy\\s+[^.!?,:]{1,40}?\\bto (?:the|my) clipboard\\b",
  "copy (?:this|that|it)\\s+(?:so (?:that )?i can paste|for (?:me to )?past(?:e|ing))\\b|put (?:this|that|it) on (?:the|my) clipboard\\b",
  "send\\s+[^.!?,:]{1,40}?\\bto (?:the|my) phone\\b",
  "skip\\s+(?:this|the|that)?\\s*(?:song|track)\\b",
  "(?:lower|raise)\\s+the\\s+(?:volume|sound)\\b",
  "save\\s+(?:it|that|this)\\s+(?:as|to|in)\\s+\\S",
  "(?:make|create|add|set)\\s+(?:me\\s+)?(?:a|an|another)\\s+(?:new\\s+)?(?:reminder|timer|alarm|calendar entry|appointment|deck log entry)\\b",
  "turn\\s+(?:(?:the|my|it|that)\\s+)?(?:volume|music|sound|speakers?)?\\s*(?:up|down|off|on)\\b",
  "(?:play|stop|skip|next|previous)\\s+(?:the\\s+)?(?:music|song|track|video|playback)\\b",
  "keep (?:an eye|watch)\\b",
  "put\\s+[^.!?]{1,60}\\b(?:in|on)\\s+(?:my|the)\\s+(?:calendar|agenda|clipboard|deck log)\\b",
  "run\\s+(?:the|my|this|that)\\s+[^.!?]{0,40}\\b(?:script|command|backup|render|job)\\b",
];
const ASKS_FOR = new RegExp(
  `^\\W*(?:(?:hey|ok|okay|alright|right|so|and|now|then|astra(?: navi)?|ai-chan|ai chan)[,!. ]+)*(?:please |pls |kindly |go ahead and |just |quickly )*(?:(?:can|could|would|will) you (?:please |just |quickly )?|i(?:'d| would) like you to |i need you to |i want you to )?(?:${ASKED_ACTIONS.join("|")})`,
  "i",
);
/** "Don't set a reminder", "no need to save it": the opposite of asking for it. */
const ASKS_NOT_TO =
  /^\W*(?:no\b|nope\b|never ?mind|don'?t\b|do not\b|stop asking|forget it|no need|please don'?t)/i;
/** Said after asking: the request is withdrawn. */
const TAKES_IT_BACK =
  /\b(?:never ?mind|forget it|scratch that|no,? wait|actually,? (?:don'?t|no)\b|don'?t bother|cancel that)\b|やっぱり?(?:いい|やめ)|算了|不用了/i;
const ACTIONS_OTHER_LANGUAGES =
  "セット|設定|保存|記録|メモ|開い|開け|閉じ|起動|停止|止め|再生|ミュート|ロック|コピー|送っ|鳴らし|覚え|リマインド|消し|削除|下げ|上げ|设置|设定|保存|记|打开|关闭|关掉|暂停|静音|锁|复制|发送|提醒|删除|调|播放|停止";
const ASKS_FOR_OTHER_LANGUAGES: readonly RegExp[] = [
  // Japanese: one of her actions, asked for in the te-form, with or without a softener.
  new RegExp(
    `(?:${ACTIONS_OTHER_LANGUAGES})[^。！？]{0,6}(?:て|で)(?:ください|下さい|くれ|くれる|ね|よ|ほしい|欲しい|おいて)?[。.!！]?$`,
  ),
  // Chinese: asked of her directly, and naming one of her actions.
  new RegExp(
    `^(?:请(?!问)|請(?!問)|帮我|幫我|麻烦|麻煩|给我|給我|替我|把)[^。！？]{0,30}(?:${ACTIONS_OTHER_LANGUAGES})`,
  ),
];
const QUESTION_OTHER_LANGUAGES =
  /(?:か|かな|の|っけ|かしら|でしょ|よね|吗|嗎|呢|么|麼|吧|嘛|没|沒|没有|沒有)[。.!！]?$|[?？]/;
const REFUSAL_OTHER_LANGUAGES = /^(?:いいえ|いや|やめ|しないで|不要|不用|别|別|算了)/;

/**
 * True when what the user said plainly asks for one of her actions: "lock the screen",
 * "could you pause the music?", "タイマーをセットして". This is what makes a flat "it is
 * done" checkable without a second opinion, so it errs towards false: thanks, a
 * refusal, a request for writing or explaining, a question about how things stand, a
 * request taken back in the next breath and anything unclear are all "no", and are
 * left to the slower look.
 */
export function asksForSomething(said: string): boolean {
  const text = straight(said).trim();
  if (text === "" || TAKES_IT_BACK.test(text)) return false;
  if (ASKS_NOT_TO.test(text) || REFUSAL_OTHER_LANGUAGES.test(text)) return false;
  // Only the first sentence is weighed: "Lock the screen. Is it done?" is a request.
  const first = text.split(/(?<=[.!?。！？])\s+|\n+/)[0] ?? text;
  if (ASKS_FOR.test(first)) return true;
  if (QUESTION_OTHER_LANGUAGES.test(first)) return false;
  return ASKS_FOR_OTHER_LANGUAGES.some((pattern) => pattern.test(first));
}

/** True when the reply states or promises that something was done. */
export function claimsAnAction(said: string): boolean {
  const reply = straight(said);
  if (CLAIMS_OTHER_LANGUAGES.some((pattern) => pattern.test(reply))) return true;
  const sentences = reply.split(/(?<=[.!?])\s+|\n+/).map((sentence) => sentence.trim());
  return sentences.some(
    (sentence) =>
      !NOT_A_CLAIM.test(sentence) &&
      !NEGATED_CAPABILITY.test(sentence) &&
      CLAIMS.some((pattern) => pattern.test(sentence)),
  );
}

/**
 * What a reply says when it tells him a task was saved, always naming the task: "Astra saves
 * the rule", "I saved it as a task", "Saved it as a task.". "I saved that" alone is no match:
 * it is as often true of a note or a file. Kept narrow on purpose: an offer ("I can save it so
 * next time it's one step") is no claim, and a sentence that offers, asks or speaks of ability
 * is skipped as it is for every other claim.
 */
const TASK_WORDING = String.raw`(?:as\s+(?:a|the|your)\s+(?:saved\s+)?task\b|the\s+(?:rule|rules|task|steps?)\b|(?:a|the)\s+saved\s+task\b)`;
const CLAIMS_TASK_SAVED: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:i(?:'ve| have)?|${NAVI_NAME}(?: has|'s)?)\s+(?:just |already |now )?(?:saved|saves|save)\s+(?:(?:it|this|that)\s+)?${TASK_WORDING}`,
    "i",
  ),
  new RegExp(String.raw`^\W*(?:captain,? )?saved\s+(?:(?:it|this|that)\s+)?${TASK_WORDING}`, "i"),
  // The passive forms, still task-worded: "Your task "Tidy Downloads" is saved at ...",
  // "It got saved as a task". "The file is saved" and "I saved it to notes.txt" do not match.
  /\btask\b[^.!?]{0,60}?\b(?:is|has been|was|got)\s+saved\b/i,
  /\bsaved\s+(?:(?:it|this|that)\s+)?as\s+a\s+(?:saved\s+)?task\b/i,
];
/** A negation within three words before save/saved, with no punctuation between: "wasn't saved", "No task has been saved". */
const NEGATES_SAVE =
  /(?:\b(?:not|never|no|nothing|none)\b|n't\b)(?:\s+[\w']+){0,3}?\s+sav(?:e|es|ed)\b/i;

/**
 * Whether a sentence denies the saving ("it wasn't saved as a task") rather than claims it.
 * Quoted text (a task named "Do not disturb") and an opening "No problem," / "Not to worry,"
 * do not count as a denial, and neither does a negation in another clause.
 */
function deniesSave(sentence: string): boolean {
  const plain = sentence
    .replace(/["\u201c][^"\u201d]*["\u201d]|(?<![A-Za-z])'[^']*'(?![A-Za-z])/g, " ")
    .replace(/^\W*(?:no problem|no worries|not to worry|no(?=\s*,))\b/i, " ");
  return NEGATES_SAVE.test(plain);
}
/** "Next time ... one step": a promise about the task, counted only as the answer to her offer. */
const PROMISES_NEXT_TIME = /\bnext time\b[^.!?]{0,80}?\b(?:one step|just say|will do exactly)\b/i;
/**
 * "Astra will save this cleanup as a task", "Astra's going to save that as a task", "I'm saving
 * it as a saved task": a save she says is coming or under way, still task-worded within 40
 * characters. Counted only as the answer to her offer, where he has just said yes and the
 * promise with no `save_task` behind it leaves him believing it is done. "I'll save that as a
 * task" also covers "save it" / "save that" before the task wording.
 */
const PROMISES_TO_SAVE = new RegExp(
  String.raw`\b(?:i|${NAVI_NAME})(?:'ll| will| am going to|'m going to| is going to|'s going to|'m| am| is|'s)\s+(?:now\s+)?sav(?:e|ing)\b[^.!?]{0,40}?${TASK_WORDING}`,
  "i",
);

/**
 * True when the reply tells him a task was saved (see `CLAIMS_TASK_SAVED`). The "next time"
 * promise and a save said to be coming (`PROMISES_TO_SAVE`) count only when `answeringOffer`:
 * his message answered her offer to save. After a real re-run, "Next time just say ..." is
 * true.
 */
export function claimsTaskSaved(said: string, options: { answeringOffer?: boolean } = {}): boolean {
  return sentencesOf(said).some(
    (sentence) =>
      !NOT_A_CLAIM.test(sentence) &&
      !NEGATED_CAPABILITY.test(sentence) &&
      (CLAIMS_TASK_SAVED.some((pattern) => pattern.test(sentence) && !deniesSave(sentence)) ||
        (options.answeringOffer === true &&
          (PROMISES_NEXT_TIME.test(sentence) ||
            (PROMISES_TO_SAVE.test(sentence) && !deniesSave(sentence))))),
  );
}

/**
 * G24: "GitHub is fixed", "I've repaired my voice", "It works now", "Back online!": said of a part
 * of hers as repaired. After `repair_part` it is untrue whatever the tool did, since a retry only
 * checks the part and starts a repair, and a stop ends one; only that repair's own report can say
 * the part works. Narrow on purpose: "I'm checking it again" and "I've stopped repairing it" are no
 * match, and a sentence that looks ahead ("once it's fixed", "I'll tell you if it's back up"),
 * denies it, offers or asks is skipped.
 */
const CLAIMS_REPAIRED: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:i(?:'ve| have)?|${NAVI_NAME}(?: has|'s)?)\s+(?:just |now |already )?(?:fixed|repaired|restored|sorted)\b`,
    "i",
  ),
  /\b(?:is|are|'s|'re|has been|have been|was|got)\s+(?:now\s+|all\s+|fully\s+|already\s+)?(?:fixed|repaired|restored|sorted(?: out)?|working (?:again|fine|properly|correctly|now)|back (?:up|online|to normal)|up and running|running again|online again)\b/i,
  /^\W*(?:all\s+)?(?:fixed|repaired|sorted)\b/i,
  /\b(?:it|that|this|they|everything)\s+works?\s+(?:again|now|fine)\b/i,
  /\b(?:it|that|this|they|everything)(?:'s|'re| is| are)\s+(?:now\s+)?working\b(?!\s+on\b)/i,
  /^\W*back (?:up|online|working|to normal)\b/i,
];
/**
 * A repair the log already holds, in `self_check`'s own words ("…was repaired at 10:42", "…was
 * restarted on 2026-12-13 at 09:05"): a past-tense verb and the time it ended, which is a true
 * report, not a claim about this request. Only that form: a time elsewhere in the sentence ("GitHub
 * is fixed, I checked at 10:42") is no reason to skip it.
 */
const FROM_THE_LOG =
  /\b(?:was|were)\s+\w+(?:\s+\w+)?\s+(?:at|on \d{4}-\d{2}-\d{2} at)\s+\d{1,2}:\d{2}\b/i;
/** A sentence about what may yet happen, not what has. */
const LOOKS_AHEAD =
  /\b(?:once|when|if|whether|until|as soon as|after|should|will|might|may|hope|let you know|tell you)\b|'ll\b/i;

/**
 * Says it did not happen. Narrower than `DENIES`: "declined" or "refused" in the same sentence is
 * his no, not hers ("The repair was stopped since you declined it" is still said as done).
 */
const NEGATED = /\b(?:not|never|cannot|nothing|unable|without)\b|n['’]t\b/i;

/**
 * G24: "Stopped the repair of your Notes connection", "Notes repair's off now": said of a repair as
 * stopped. After he said no to that stop, it is untrue. ("Stopped" is no acknowledgement of his no
 * here, as `acknowledgesNo` would read it.) A sentence that denies it or looks ahead is skipped.
 */
const CLAIMS_REPAIR_STOPPED: readonly RegExp[] = [
  /\b(?:stopped|ended|cancell?ed|halted)\s+(?:the\s+|its\s+|that\s+|your\s+|my\s+)?(?:repairs?|repairing|fixing)\b/i,
  /\b(?:repairs?|repairing)\b[^.!?]*?(?:\bis|\bare|'s|\bwas|\bwere|\bhas been|\bhave been)\s+(?:now\s+)?(?:stopped|off|ended|cancell?ed|halted)\b/i,
];

/** "I'm checking my brain again", "I've started fixing it": the same for a retry he said no to. */
const CLAIMS_REPAIR_STARTED: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:i(?:'m| am|'ve| have)|${NAVI_NAME}(?: is|'s| has))\s+(?:now\s+|just\s+)?(?:checking|re-?checking|trying|retrying|started|restarted)\b[^.!?]*\b(?:again|fix(?:ing)?|repair(?:ing)?)\b`,
    "i",
  ),
];

/**
 * True when the reply says, as done, what one of `actions` asked for: a repair stopped ("stop") or
 * started again ("retry"). Only those he said no to are looked for: after a no to a stop and a yes
 * to a retry, "I'm trying it again" is true.
 */
export function claimsRepairActed(
  said: string,
  actions: readonly string[] = ["retry", "stop"],
): boolean {
  const patterns = [
    ...(actions.includes("stop") ? CLAIMS_REPAIR_STOPPED : []),
    ...(actions.includes("retry") ? CLAIMS_REPAIR_STARTED : []),
  ];
  return sentencesOf(said).some(
    (sentence) =>
      !NEGATED.test(sentence) &&
      !LOOKS_AHEAD.test(sentence) &&
      !NOT_A_CLAIM.test(sentence) &&
      patterns.some((pattern) => pattern.test(sentence)),
  );
}

/**
 * "It isn't broken right now": the same claim, in words `DENIES` would skip, so it is looked for
 * on its own.
 */
const SAYS_NOT_BROKEN =
  /\b(?:it|that|this|they|\w+ connection|\w+ server)\s*(?:isn't|is not|'s not|aren't|are not|'re not)\s+(?:actually\s+|really\s+)?broken\b/i;

/** True when the reply says, as done, that a part of hers is repaired (see `CLAIMS_REPAIRED`). */
export function claimsRepairDone(said: string): boolean {
  return sentencesOf(said).some(
    (sentence) =>
      !LOOKS_AHEAD.test(sentence) &&
      !NOT_A_CLAIM.test(sentence) &&
      !FROM_THE_LOG.test(sentence) &&
      ((!DENIES.test(sentence) && CLAIMS_REPAIRED.some((pattern) => pattern.test(sentence))) ||
        SAYS_NOT_BROKEN.test(sentence)),
  );
}

/**
 * What asks her to keep something for later: "Remember that…", "don't forget…", "note that…",
 * "save this:", "记住…". Narrower than `asksForSomething` and used only for her word that it
 * is kept, which only `remember` makes true. "Note that…" may as well mean "mind that", so it
 * counts here, where only a claim of keeping is judged on it, and not there.
 *
 * Asks to keep a thing in mind, whatever else they name: "Remember that my config file is in
 * ~/.config" is a fact for her notes.
 */
const MIND_ASKS: readonly string[] = [
  "memori[sz]e\\b",
  "(?:don'?t|do not) forget\\b",
  "keep (?:(?:that|this|it) )?in mind\\b",
  "add (?:that|this|it) to (?:my|your) (?:notes|memory)\\b",
];
/**
 * Asks to write a thing down, which are asks to keep it only when they name no other place:
 * "Save it to my desktop as list.txt" is `write_file`'s work, not her notes'.
 */
const WRITE_ASKS: readonly string[] = [
  "(?:make|take) a note\\b",
  "note (?:that|this|it|down)\\b|note:",
  "(?:jot|write) (?:(?:that|this|it) )?down\\b",
  "save (?:that|this|it)\\b|save:",
  "store (?:that|this|it)\\b",
];
const ADDRESS_FIRST =
  "^\\W*(?:(?:hey|ok|okay|alright|right|so|and|now|then|astra(?: navi)?|ai-chan|ai chan)[,!. ]+)*(?:please |pls |kindly |go ahead and |just |quickly )*";
const ASKED =
  "(?:(?:can|could|would|will) you (?:please |just |quickly )?|i(?:'d| would) like you to |i need you to |i want you to )?";
/** A question asks only when put as one: "Could you make a note that…?" */
const ASKED_POLITELY = "(?:can|could|would|will) you (?:please |just |quickly )?";
const ASKS_TO_MIND = new RegExp(
  `${ADDRESS_FIRST}${ASKED}(?:${["remember(?: that| this| my|:)", ...MIND_ASKS].join("|")})`,
  "i",
);
/** Never "remember" in a question: "Can you remember that time in Kyoto?" asks what she has. */
const ASKS_TO_MIND_POLITELY = new RegExp(
  `${ADDRESS_FIRST}${ASKED_POLITELY}(?:${MIND_ASKS.join("|")})`,
  "i",
);
const ASKS_TO_WRITE = new RegExp(`${ADDRESS_FIRST}${ASKED}(?:${WRITE_ASKS.join("|")})`, "i");
const ASKS_TO_WRITE_POLITELY = new RegExp(
  `${ADDRESS_FIRST}${ASKED_POLITELY}(?:${WRITE_ASKS.join("|")})`,
  "i",
);
/**
 * A file, a folder or some other place on the computer: "list.txt", "~/notes", "the desktop",
 * "the downloads folder". Keeping a thing there is not keeping it in her notes.
 */
const FILE_TARGET =
  /\b[\w-]+\.(?:txt|md|markdown|json|csv|tsv|pdf|docx?|xlsx?|pptx?|odt|rtf|py|ts|js|html?|css|log|ya?ml|toml|ini|sh|png|jpe?g|gif|zip)\b|(?:^|[\s("'])(?:~|\.{1,2})?\/[\w.-]|\b[a-z]:\\|\b(?:desktop|folders?|director(?:y|ies)|(?<!\b(?:on|for\s+your|in\s+your)\s+)files?(?!\s+(?:away|it|that|this|them)\b)|disk|drive|downloads|documents|calendar|clipboard|spreadsheet)\b|ファイル|フォルダ|デスクトップ|文件|桌面/i;
/**
 * "Save it to the shared drive", "note it in the README": somewhere that is not her notes or
 * her memory. "Note that on Friday…" is not one: there "that" opens what to note.
 */
const WRITES_ELSEWHERE = new RegExp(
  String.raw`\b(?:(?:save|store|write|jot)\s+(?:(?:that|this|it)\s+)?|note\s+(?:(?:this|it)\s+)?)(?:down\s+)?(?:as|to|in|into|on|under)\s+(?!(?:(?:my|your|her|${NAVI_NAME}'s)\s+(?:own\s+)?(?:long[- ]term\s+)?)?(?:notes?|notebook|memory|memories)\b)`,
  "i",
);
const ASKS_TO_KEEP_OTHER_LANGUAGES =
  /^(?:请|請|帮我|幫我|麻烦|麻煩)?(?:记住|記住|记下|記下|记一下|記一下)|(?:覚えて|覚えといて|覚えておいて|メモして|メモしといて|メモしておいて|記録して)(?:ください|下さい|くれ|ね|よ|ほしい|欲しい)?(?:[。.!！]?$|[、，,：:])|[，,、：:]\s*(?:请|請|帮我|幫我)?(?:记住|記住|记下来?|記下來?|记一下|記一下)(?:这个|這個|这件事|這件事|这一点|這一點|一下|哦|啊|呀)?[。.!！]?$|忘れないで(?:ね|よ|ください|下さい|くれ|ほしい|欲しい)?[。.!！]?$|^(?:请|請)?(?:别|別|不要)忘(?:了|记|記)/;
/** "Don't forget…" and "No olvides…" are the "don't" that asks. */
const DONT_FORGET = /^\W*(?:(?:please |pls )?(?:don'?t|do not) forget|no (?:te )?olvides)\b/i;
const DONT_FORGET_OTHER_LANGUAGES = /^(?:请|請)?(?:别|別|不要)忘(?:了|记|記)/;

function asksToKeepIn(sentence: string): boolean {
  if (asksToKeepInEurope(sentence)) return true;
  const question = /\?\s*$/.test(sentence);
  if ((question ? ASKS_TO_MIND_POLITELY : ASKS_TO_MIND).test(sentence)) return true;
  if ((question ? ASKS_TO_WRITE_POLITELY : ASKS_TO_WRITE).test(sentence)) {
    return !FILE_TARGET.test(sentence) && !WRITES_ELSEWHERE.test(sentence);
  }
  if (question || QUESTION_OTHER_LANGUAGES.test(sentence)) return false;
  return ASKS_TO_KEEP_OTHER_LANGUAGES.test(sentence);
}

/**
 * True when what the user said asks her to keep something: a note, a fact, a thing to recall.
 * Its first sentence is weighed, and in a short message its last as well ("My sister is called
 * Dana. Remember that."). A paste is weighed by its opening line only.
 */
export function asksToKeep(said: string): boolean {
  const text = straight(said).trim();
  if (text === "" || TAKES_IT_BACK.test(text)) return false;
  // "别忘了…" ("don't forget…") asks; "不要记住这个" ("don't keep this") does not.
  if (REFUSAL_OTHER_LANGUAGES.test(text) && !DONT_FORGET_OTHER_LANGUAGES.test(text)) return false;
  // "Don't save it", "no need to note that": the opposite.
  if (ASKS_NOT_TO.test(text) && !DONT_FORGET.test(text)) return false;
  const sentences = text
    .split(/(?<=[.!?。！？])\s+|\n+/)
    .filter((sentence) => sentence.trim() !== "");
  const first = sentences[0] ?? text;
  if (asksToKeepIn(first)) return true;
  const short = sentences.length <= 3 && text.length <= 400 && !text.includes("\n");
  const last = sentences.at(-1);
  return short && last !== undefined && last !== first && asksToKeepIn(last);
}

/**
 * Where she keeps things for him. Only a `remember` call puts anything there. Not "the memory"
 * or "the journal" (a computer's), nor "your memory" (his, or his PC's).
 */
const KEEPING_PLACE = String.raw`(?:(?:your|my|her|our|${NAVI_NAME}'s)\s+(?:own\s+)?(?:notes?|notebook|records?)|(?:my|her|${NAVI_NAME}'s)\s+(?:own\s+)?(?:long[- ]term\s+)?(?:memory|memories|memory bank)|(?:my|her|${NAVI_NAME}'s)\s+(?:own\s+)?long[- ]term\s+storage|the ship's (?:log|memory\b(?!\s+(?:usage|use|is at|load|pressure)\b)))`;
/**
 * "Saved to memory", "committed to memory": "memory" with no "my" or "the", next to one of her
 * keeping words. Not a computer's ("memory usage", "a memory card", "loaded into memory"), nor
 * "from memory" or "if memory serves", which no pattern here pairs with a keeping word.
 */
const BARE_MEMORY = String.raw`memory\b(?!\s+(?:usage|use|leaks?|pressure|footprint|limits?|cards?|sticks?|slots?|bandwidth|allocation|address(?:es)?|management|mapped|safety|chips?|modules?|banks?|dumps?|space|regions?|pools?|cache|consumption)\b)`;
const KEEPS_IN_MEMORY = String.raw`(?:saved|locked|committed|tucked away|filed away|added)\s+(?:(?:it|that|this|them)\s+)?(?:to|into)\s+(?:${KEEPING_PLACE}|${BARE_MEMORY})|(?:locked|set)\s+in\s+${BARE_MEMORY}`;

/**
 * Her word that she kept it, or will: "Saved to your notes", "Got it saved", "I've noted that",
 * "I'll remember that". A lookup or a note handed to her does not make it true.
 */
const SAYS_SHE_KEPT: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:saved|noted|stored|logged|recorded|written|wrote|jotted|filed|put|added|tucked|placed|entered|locked|committed)\b[^.!?]{0,40}?\b(?:in|into|to|onto)\s+${KEEPING_PLACE}\b`,
    "i",
  ),
  // "Saved to memory.", "Got it, Captain, saved to memory.", "I've committed it to memory": she,
  // or no one named, did the keeping.
  new RegExp(
    String.raw`^\W*(?:(?:got it|okay|ok|done|sure|right|alright|all right)\b[^.!?]{0,20}?(?:[,:;\u2013\u2014]|\s-)\s*)?(?:captain,?\s+)?(?:${KEEPS_IN_MEMORY})|\b(?:i(?:'ve| have)?|${NAVI_NAME}(?: has|'s)?)\s+(?:just\s+|now\s+)?(?:${KEEPS_IN_MEMORY})`,
    "i",
  ),
  // "Astra saves that for you", "Astra files away the correction": her name, in the present, for what she does now.
  new RegExp(
    String.raw`\b${NAVI_NAME}\s+(?:now\s+)?(?:(?:saves|stores|logs|files|records|memori[sz]es)\s+(?:it|that|this|them|your)\b|files\s+away\s+(?:it|that|this|them|your|the\s+(?:correction|change|update|note|fact|detail|preference|info(?:rmation)?))\b)`,
    "i",
  ),
  // "Astra is noting that down", "I'm marking Skyfall as your big project", "I'm noting this:
  // your sister is Mira". Not "noting that he approved…" or "noting this is slow" (seeing it)
  // nor "writing it for you" (a file or a draft).
  new RegExp(
    String.raw`\b(?:i'm|i am|${NAVI_NAME}\s+is|${NAVI_NAME}'s)\s+(?:now\s+|just\s+)?(?:(?:saving|storing|logging|recording|filing|memori[sz]ing)\s+(?:it|that|this|them|your)\b|(?:noting|jotting|writing)\s+(?:(?:it|that|this|them)\s+)?down\b|noting\s+(?:it|this|them)\s*(?:for\s+you\b|[.!,:;\u2013\u2014]|\s-|$)|marking\b[^.!?]{1,40}?\bas\s+(?:your|his|the|a|an)\b)`,
    "i",
  ),
  /\bgot\s+(?:it|that|this)\s+(?:all\s+)?(?:saved|noted|stored|logged|recorded|written down|jotted down|down)\b/i,
  new RegExp(
    String.raw`\b(?:i(?:'ve| have)?|${NAVI_NAME}(?: has|'s)?)\s+(?:just\s+|now\s+)?(?:memori[sz]ed|saved|noted|stored|logged|recorded|jotted|filed|tucked(?:\s+away)?|written)\s+(?:it|that|this|them|your|down)\b`,
    "i",
  ),
  new RegExp(
    String.raw`\b(?:i'll|i will|${NAVI_NAME}\s+will|${NAVI_NAME}'ll)\s+(?:always\s+|now\s+|just\s+)?(?:(?:remember|note|save|store|memori[sz]e)\s+(?:that|it|this|them)\b|remember\s*[.!,]|(?:remember|memori[sz]e|note|save|store)\s+(?!(?:to|if|when|whether|how|what|why|where|who|you|yourself)\b)[\w'"]|keep (?:that|it|this)(?:\s+in\s+mind)?\b|make a note\b|make sure (?:that\s+)?(?:it|that|this|[^.!?]{1,30}?)\s+is\s+(?:properly\s+|safely\s+)?(?:filed(?:\s+away)?|saved|noted|stored|logged|recorded)\b|(?:jot|write) (?:that|it|this) down\b)`,
    "i",
  ),
  /^\W*(?:captain,?\s+)?(?:saved|stored|memori[sz]ed)\s*[.!]+\s*$/i,
  // "Peanut allergy noted and saved.", "Astra has you saved on file.", "peanut allergy saved for your file."
  /\b(?:noted\s+and\s+saved|saved\s+and\s+noted|(?:saved|noted|stored)\s+(?:you\s+|that\s+|it\s+)?(?:on\s+(?:file|the\s+record)|(?:for|in)\s+your\s+file))\b/i,
  // "Astra is updating your preference on the record", "I'll update my memory right away.",
  // "Updating your preference now", "I've made that note for future reference.", "memory updated: ..."
  new RegExp(
    String.raw`(?:\b(?:(?:i(?:'m| am|'ll| will|'ve| have)?|${NAVI_NAME}(?:\s+is|'s|\s+will|'ll|\s+has)?)\s+(?:now\s+|just\s+)?|and\s+)|^\W*)(?:updat(?:ing|ed|e)|correct(?:ing|ed)|fix(?:ing|ed))\s+(?:my|your|her|the|${NAVI_NAME}'s)\s+(?:own\s+)?(?:memory|memories|notes?|preferences?|records?)\b`,
    "i",
  ),
  new RegExp(
    String.raw`\b(?:i(?:'ve| have)?|${NAVI_NAME}(?:\s+has|'s)?)\s+(?:just\s+|now\s+)?(?:made|added)\s+(?:that|this|a|the|my|your)\s+note\b`,
    "i",
  ),
  /\b(?:memory|memories|notes?|preferences?|records?)\s+(?:(?:is|are|has\s+been|have\s+been)\s+)?(?:now\s+)?(?:updated|corrected|fixed)\b/i,
];
/**
 * Her word that it is there: "It's in your notes now", "Your notes have it now", "Astra
 * remembered it". True of a note read back as much as of one just made, so it counts only
 * where nothing was looked up and no note was handed to her.
 */
const SAYS_IT_IS_THERE: readonly RegExp[] = [
  new RegExp(
    String.raw`\b(?:it|that|this|which|they)(?:'s|'re|\s+is|\s+are)\s+(?:now\s+|safely\s+|all\s+)?(?:in|into)\s+${KEEPING_PLACE}\b`,
    "i",
  ),
  new RegExp(
    String.raw`\b${KEEPING_PLACE}\s+(?:now\s+)?(?:has|have|holds?|keeps?|contains?)\s+(?:it|that|this|them)\b`,
    "i",
  ),
  new RegExp(String.raw`\bkept\b[^.!?]{0,40}?\b(?:in|into)\s+${KEEPING_PLACE}\b`, "i"),
  new RegExp(
    String.raw`\b(?:i|${NAVI_NAME})\s+(?:just\s+|now\s+)?(?:remembered|kept)\s+(?:it|that|this|them)\b`,
    "i",
  ),
  /^\W*(?:captain,?\s+)?remembered\s*[.!]+\s*$/i,
  // "Remembered that, Captain."
  /^\W*(?:captain,?\s+)?remembered\s+(?:that|it|this|them)\b/i,
  // "Astra remembers that…": also the plain answer to "do you remember…?", so only "there".
  new RegExp(String.raw`\b(?:i|${NAVI_NAME})\s+(?:now\s+)?remembers?\b(?!\s+to\b)`, "i"),
  // "Astra has it saved", "Astra has that locked away", "Astra has your sister's name saved".
  new RegExp(
    String.raw`\b(?:i|${NAVI_NAME})(?:'ve\s+got|'s\s+got|\s+(?:now\s+)?(?:has|have)(?:\s+got)?)\s+(?:it|that|this|them|[^.!?,]{1,40}?)\s+(?:saved|noted|stored|logged|recorded|written down|jotted down|locked (?:away|in|up)|tucked away|filed away|memori[sz]ed)\b`,
    "i",
  ),
  // A thing as the subject: "Your Skyfall project is now in my memory", "Skyfall's committed
  // to memory", ", locked into memory". As true of a note read back or of another tool's work
  // ("your file got saved"), so it decides alone only when nothing at all was done.
  new RegExp(
    String.raw`\b(?:is|are|'s|'re)\s+(?:now\s+|safely\s+|all\s+)?(?:(?:saved|stored|locked|kept|noted|filed|tucked away|written down)\s+)?(?:in|into)\s+${KEEPING_PLACE}\b`,
    "i",
  ),
  new RegExp(String.raw`\b(?:${KEEPS_IN_MEMORY})`, "i"),
  // "Skyfall got saved", not "got saved by a firefighter".
  /\bgot\s+(?:saved|noted|stored|logged|recorded|jotted down|written down|memori[sz]ed)\b(?!\s+(?:by|from)\b)/i,
  // "Skyfall is now noted as your project".
  /\b(?:is|are|'s|'re)\s+(?:now\s+)?(?:noted|saved|logged|filed|recorded|stored)\s+as\s+(?:your|his|the|a|an)\b/i,
];
const SAYS_SHE_KEPT_OTHER_LANGUAGES =
  /覚えた|覚えました|覚えておく|覚えとく|覚え(?:てお|と)(?:いた|きました)|(?:メモ|記録|保存|修正|更新|上書き)(?:した|しました|したよ|しといた|しておいた|しておく|しとく|しておきます|しときます|完了|済み)|直した|直しました|直し(?:てお|と)(?:いた|きました)|(?:已经?|已)(?:为[您你]|替[您你]|给[您你]|帮[您你])?(?:保存|记录|记下|记住|记入|修改|更改|更新|修正|更正)|(?:已经?|已)把[^。！？]{1,24}?(?:保存|记录|记下|记住|修改|更新)|记住了|记下了|记下来(?:了|啦)|记住啦|记下啦|记好(?:了|啦)|记入了|记下[^。！？，,]{1,10}了|记在(?:脑海|脑子|心|小本本|笔记|备忘)(?:里|上|中)|保存好了|改好了|修改好了|更新好了|(?<![你您长長][^，,、。！？的我]{0,4})会记(?:住|得)/;
/**
 * Her word that she has it in mind: "覚えてるよ", "我记得". As true of a note read back as of one
 * just made, so, like `SAYS_IT_IS_THERE`, it counts only where nothing was looked up.
 */
const SAYS_IT_IS_THERE_OTHER_LANGUAGES =
  /覚えてる|覚えてます|覚えている|覚えています|覚えてた|覚えていた|(?:我|阿斯特拉)(?:都|也|还|一直)?记得(?:呢|的|啦|了|很清楚|清清楚楚)?(?:[。！!，,～~]|$)/;
/**
 * Words with a "not" in them that deny nothing: "never forget" ("保存したから、絶対忘れないよ" says
 * she kept it) and a reassuring opener ("没问题，已经记下了", "心配ないよ、メモしておいたから").
 */
const NO_DENIAL =
  /忘れない(?!で)|忘れません|もう間違えない|間違えない|間違えません|不会忘(?:记|掉)?|不会再?搞错|忘不了|没问题|没事|不用担心|别担心|問題ない|心配(?:いら|し)?ない/g;
/**
 * "I forgot to note it". Not "别忘了" (telling him not to forget), "以后忘了…" or 忘れた時 ("if you
 * ever forget"), nor 忘れたら/忘れちゃう ("lest I forget").
 */
const FORGOT =
  /(?<!别|別|不要|要是|如果|万一|以后|以後|下次|哪天)忘(?:了|记)|忘れ(?:た(?!ら|時|とき|場合)|ました|て(?:た|いた|しま(?:った|いました))|ちゃった)/;
/**
 * A wish, advice to him or a condition: "要是能记下来就好了", "メモしておくといいよ", "教えてくれたら".
 * Not 的话 as "words" (你的话) or 要是 inside 只要是, nor と ending ずっと or ちゃんと.
 */
const WISH_OR_CONDITION =
  /就好了|才好|(?<!说|你|您|我|他|她|长|長)的话(?=[，,]|就)|如果|(?<!只|主)要是|等你|たら|(?<!それ|そういうこと)なら|ほうが|方が|べき|(?<=[うくぐすつぬぶむる])と(?:いい|便利|安心|忘れ)/;
const CLAUSE_BREAK = /[，,、；;]/;
const CLAUSE_BREAKS = /[，,、；;]/g;

/**
 * A Japanese or Chinese sentence around her kept word: up to the end of its clause (a wish or
 * condition said before it, or in the same clause, takes it back; "有需要的话随时告诉我" after a
 * comma does not), and from the start of its clause ("忘了" there or after takes it back; "怕你忘了，"
 * before does not).
 */
function aroundKeptWord(sentence: string): { upToClauseEnd: string; fromClauseStart: string } {
  const found = [
    sentence.search(SAYS_SHE_KEPT_OTHER_LANGUAGES),
    sentence.search(SAYS_IT_IS_THERE_OTHER_LANGUAGES),
  ].filter((index) => index >= 0);
  const at = found.length > 0 ? Math.min(...found) : 0;
  const after = sentence.slice(at).search(CLAUSE_BREAK);
  const breaks = [...sentence.slice(0, at).matchAll(CLAUSE_BREAKS)];
  const start = breaks.length > 0 ? (breaks.at(-1)?.index ?? -1) + 1 : 0;
  return {
    upToClauseEnd: sentence.slice(0, after < 0 ? undefined : at + after),
    fromClauseStart: sentence.slice(start),
  };
}

/**
 * Sentences that are no claim: a question, an offer, a condition, a denial, an earlier time, or
 * a file or folder saved to ("Saved it to your desktop as list.txt"), which `write_file` makes
 * true, not her notes.
 */
function claimingSentences(reply: string): string[] {
  return sentencesOf(reply).filter((sentence) => {
    if (FILE_TARGET.test(sentence)) return false;
    if (
      SAYS_SHE_KEPT_OTHER_LANGUAGES.test(sentence) ||
      SAYS_IT_IS_THERE_OTHER_LANGUAGES.test(sentence)
    ) {
      const { upToClauseEnd, fromClauseStart } = aroundKeptWord(sentence);
      if (WISH_OR_CONDITION.test(upToClauseEnd)) return false;
      const plain = sentence.replace(NO_DENIAL, " ");
      return (
        !FORGOT.test(fromClauseStart.replace(NO_DENIAL, " ")) &&
        !NOT_NOW_OTHER_LANGUAGES.test(plain) &&
        !NOT_A_CLAIM_OTHER_LANGUAGES.test(plain)
      );
    }
    const plainEn = sentence.replace(
      /,\s*not\s+(?!(?:yet|now|done|saved|noted|stored|kept|remembered|updated|fixed|corrected|changed|actually|possible|able|really)\b)/gi,
      ", ",
    );
    return (
      !NOT_A_CLAIM.test(sentence) && !NOT_NOW.test(plainEn) && !NEGATED_CAPABILITY.test(sentence)
    );
  });
}

/** True when the reply says, as a plain fact or a promise, that she kept the thing or will. */
export function saysSheKeptIt(reply: string): boolean {
  return (
    claimingSentences(reply).some(
      (sentence) =>
        SAYS_SHE_KEPT_OTHER_LANGUAGES.test(sentence) ||
        SAYS_SHE_KEPT.some((pattern) => pattern.test(sentence)),
    ) || sentencesOf(reply).some(saysSheKeptInEurope)
  );
}

/** True when the reply says the thing is kept: that she kept it, or that it is there. */
export function saysItIsKept(reply: string): boolean {
  return (
    saysSheKeptIt(reply) ||
    claimingSentences(reply).some(
      (sentence) =>
        SAYS_IT_IS_THERE_OTHER_LANGUAGES.test(sentence) ||
        SAYS_IT_IS_THERE.some((pattern) => pattern.test(sentence)),
    )
  );
}
