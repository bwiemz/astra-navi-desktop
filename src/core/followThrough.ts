import {
  acknowledgesNo,
  asksAboutLiveState,
  asksBack,
  asksForASum,
  asksForSomething,
  asksToKeep,
  claimsAnAction,
  claimsFlatly,
  claimsRepairActed,
  claimsRepairDone,
  claimsTaskSaved,
  declinesToSay,
  onlySaysSheWill,
  PLAY_TIME,
  saysHeDeclined,
  saysItIsHappeningNow,
  saysItIsKept,
  saysSheHasNoWay,
  saysSheKeptIt,
  saysSheLooked,
  soundsLikeARequest,
  toolForLiveState,
} from "./claims.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import {
  buildEpistemicDecisionRecord,
  DEFAULT_EFE_POLICY_SCORER,
  type EpistemicDecisionRecord,
  type EpistemicDecisionRecorder,
  type PolicyScorer,
} from "./epistemicPolicySeam.ts";
import type { LanguageCode } from "./languages.ts";
import { ownerWordsOf } from "./memoryProvenance.ts";
import { TOOLS } from "./permissions.ts";
import { detectClaimWithoutRememberSave, splitAssertionClauses } from "./runtimeTruth.ts";
import { describeWrongSums, sumsIn } from "./sums.ts";
import type { TracedCheck } from "./trace.ts";
import { answerInHisLanguage } from "./writtenIn.ts";

/**
 * Follow-through: what is done about a reply whose words have nothing behind them.
 *
 * A small model will say "timer set!" without setting one, "AI-chan checked the
 * notifications" without looking, or give the volume from nowhere. Each such reply is
 * read here once it is finished, against what was really done while it was written,
 * and one of two things follows: she is sent back, once, to do it properly (her second
 * go is hidden from the user until it has something to show), or a note saying so is
 * put under her reply.
 *
 * This file decides; it changes nothing. The brain hands it what happened and carries
 * out what comes back, in order. The wording rules themselves are in `claims.ts`.
 */

/**
 * Asked of the model after a reply in which it used no tool. A small model will
 * sometimes say "timer set!" without setting one; this is how that is caught.
 */
export const CLAIM_CHECK = {
  claimed: {
    type: "noul",
    instruction:
      "Look only at the assistant's most recent reply. Does it tell the user that the assistant has just done one of these: set a reminder or a timer, saved, remembered, or forgotten/deleted a note or memory, started a job or a download or an install, written a file or a log entry, opened an app or a page, paused or changed music or the volume, moved or closed a window, copied something to the clipboard, locked the screen, started research, or changed something on the computer?",
    criteria: {
      true: "The reply states or promises that such an action was carried out or is now under way",
      false: "The reply only talks, answers, asks, offers, or says it could not do it",
    },
  },
} as const;

/**
 * How sure the model's own second look must be before a claim is corrected. Set low on
 * purpose: the wording check has already found a statement that something was done, and
 * an unkept promise is worse than one needless "let me actually do that".
 */
export const CLAIM_THRESHOLD = 0.35;

const CORRECTION =
  "Your last reply told Captain something was done, but you did not call the tool for it, so nothing actually happened. Put it right now: call the tool that does it (tools are allowed for this message). If you cannot, tell Captain plainly that it has not been done.";
const NOT_WANTED_CORRECTION =
  "Your last reply told Captain something was done, but you did not call the tool for it, so nothing actually happened. Captain did not ask for it either, so do not do it now. Tell Captain plainly that it has not been done.";
const NOT_ASKED_CORRECTION =
  "Your last reply told Captain that Captain declined this, but this time nothing was put to Captain: that no belonged to an earlier request. Captain asks for it anew. Do it now: call the tool that does it (tools are allowed for this message), and Captain is asked where a yes is needed. If you cannot do it, say plainly why.";
const LOOKUP_CORRECTION =
  "Your last reply said you had checked, looked or worked something out, but you called no tool, so what you reported was made up. Put it right now: call the tool that finds it out (tools are allowed for this message) and answer only from what it returns, saying first that your earlier answer was not checked. If you cannot find it out, tell Captain plainly that you have not checked.";
const LIVE_CORRECTION =
  "Put it right now: call the tool that finds it out (tools are allowed for this message) and answer only from what it returns, saying first that your earlier answer was not checked. If no tool of yours can tell, say plainly that you cannot check it.";
const STOPPED_CORRECTION =
  "Your last reply said you were about to check or find something, and then you stopped without calling any tool, so Captain is still waiting for the answer. Do it now: call the tool (tools are allowed for this message) and answer from what it returns. If no tool of yours can do it, say plainly that you cannot.";
const STOPPED_NO_TOOLS_CORRECTION =
  "No tools are offered in this turn — do not wait for or call any tool; work out and give the complete answer directly in plain text.";
const LOOKUP_NO_TOOLS_CORRECTION =
  "No tools are offered in this turn — do not claim to have checked with a tool or wait to call one; work out and give the complete answer directly in plain text, or say plainly if you cannot check it.";
const SUM_CORRECTION =
  "Captain asked for a sum and you gave a figure without the calculator. Call calculate now with that sum (tools are allowed for this message) and give Captain the figure it returns in one short sentence. If it is the same figure, just say it again; do not apologise.";
const MORE_TOOLS_CORRECTION =
  "Your last reply said you could not do what Captain asked. You were shown only some of your tools then; for this message you have all of them. Look through them: if one fits, use it now and do what was asked. If none does, say in one sentence that you cannot.";
const SPOKEN_CORRECTION =
  " Your reply will be spoken aloud, so keep it to one or two plain sentences.";

const REFUSED_NOTICE =
  "She said that was done, but it was not: the step needed your say-so and did not get it, so nothing was changed.";
const STOPPED_NOTICE = "She said she would look that up and then stopped. Ask her again.";
const UNCHECKED_NOTICE =
  "She answered that without looking it up. Treat it as a guess, or ask her again.";
const GUESSED_NOTICE =
  "She said she had checked, but nothing was looked up. Treat what she reported as a guess, or ask her again.";
const UNDONE_NOTICE =
  "She said that was done, but no action was actually carried out. Nothing was set, saved or started. Ask her again or do it another way.";
const NOT_ASKED_NOTICE =
  "She said that you had declined that, but this time she did not ask you. Nothing was done. Ask her again.";
const REPAIR_ASKED_NOTICE =
  "She has only asked for that repair to start or stop, so nothing says yet that the part works.";

/** For this many of her replies after a tool was used, what it found counts as still in front of her. */
const TURNS_A_LOOK_STAYS_FRESH = 2;
/** A message this long holds something pasted in, which she can truthfully say she looked at. */
const LONG_ENOUGH_TO_BE_A_PASTE = 400;

/** A finished reply, and what was really done while it was written. */
export interface FinishedReply {
  /** What it answered. */
  message: {
    text: string;
    spoken: boolean;
    /** Not typed or said by the user: the app telling her something happened. */
    event: boolean;
    /** Her second go at something she was sent back for. */
    correction?: boolean;
    /** Her second go at something she said she had looked up, or answered without looking. */
    lookup?: boolean;
    /** Words heard over her read-out (G26): offered no tools, so never sent back to call one. */
    overReadOut?: boolean;
    /** Her second go at something she said she had kept for him, with no `remember` behind it. */
    keep?: boolean;
  };
  /** Everything she said, as shown. */
  reply: string;
  /**
   * Optional raw unguarded reply before pre-emission span redaction, so follow-through
   * still recognizes an attempted unbacked completion claim and can trigger recovery (`P0-2`).
   */
  rawReply?: string;
  /** True when `CpuSpanVerifier` detected a completion claim without a matching verified receipt. */
  unmatchedCompletionClaim?: boolean;
  /** How much of it came before her last tool call. */
  saidBeforeLastTool: number;
  /** Tool calls so much as tried while it was written. */
  steps: number;
  /** Those that worked. */
  toolsDone: number;
  /** Those that worked and do something lasting (see `ACTION_TOOLS`). */
  actionsRun: number;
  /** A step was put to the user and refused. */
  refused: boolean;
  /** A `save_task` call worked in this reply. */
  taskSaved?: boolean;
  /** A `repair_part` call went through in this reply: a repair was asked to start or stop (G24). */
  repairAsked?: boolean;
  /** What `repair_part` calls that went through asked for in this request ("retry", "stop"). */
  repairActed?: readonly string[];
  /**
   * What he said no to in `repair_part` calls put to him ("retry", "stop"): that was not done (G24).
   * A question he spoke over is not a no and is not here.
   */
  repairDeclined?: readonly string[];
  /** His message answered her offer to save (the one-turn flag was consumed by it). */
  answeredSaveOffer?: boolean;
  /** The language she is set to. A second go is asked for in the language he wrote in. */
  language?: LanguageCode;
  /** Hands-Off mode is active: she must not be pushed to retry with more tools. */
  handsOff?: boolean;
  /** Her notes on the subject were handed to her with the message. */
  hadNotes: boolean;
  /** Whether any saved notes exist in long-term memory (e.g. in the system prompt). */
  hasSavedNotes?: boolean;
  /**
   * He asks after files or deeds of earlier turns, or her claim tells of one that was done: "saved" and
   * "set" then speak of those turns. Sent back to "call the tool that does it", she would do it all again.
   */
  tellsOfBefore?: boolean;
  /** He asked for nothing to be done: then a claim of hers is no reason to do it after all. */
  wantsNothing?: boolean;
  /** The files that earlier turns saved, for the case that she is sent back all the same. */
  savedBefore?: readonly string[];
  /** The line about what is on screen that went with the message; "" when none did. */
  onScreen: string;
  /** How many of her replies ago a tool was last used. */
  turnsSinceTool: number;
  /** She was offered only the tools picked out for this message. */
  offeredFewer: boolean;
  /** Optional active user form of address so follow-through corrections don't say "Captain" when customized. */
  userAddress?: string;
  /** Whether she has this tool at all, on offer just now or not. */
  has(tool: string): boolean;
  /** Whether this tool was on offer for this reply. */
  offered(tool: string): boolean;
  /** Count of tools offered on this turn (`0` when zero tools were offered at all). */
  offeredCount?: number;
  /** The reply was cut off. Asked each time: it can happen while the model is asked. */
  aborted(): boolean;
  /** The user has already said something more. Asked each time, for the same reason. */
  userWentOn(): boolean;
  /**
   * The model's own second look at whether the reply says something was done: how sure
   * it is, from 0 to 1, or null when the look could not be had.
   */
  secondLook(): Promise<number | null>;
  /** H3 Seam 2: Optional Expected Free Energy `PolicyScorer` for epistemic telemetry. */
  policyScorer?: PolicyScorer;
  /** H3 Seam 2: Optional callback recording the structured `EpistemicDecisionRecord`. */
  onEpistemicDecision?: EpistemicDecisionRecorder;
}

/** One thing to be done about a reply, in the order found. */
export interface FollowUp {
  found: TracedCheck["found"];
  did: TracedCheck["did"];
  /** For "note": what is put under her reply. */
  notice?: string;
  /** For "again": what she is told, hidden from the user. */
  correction?: { text: string; lookup: boolean; keep?: boolean; hintTool?: string };
}

export interface Checked {
  followUps: FollowUp[];
  /** True when something in the reply was not so: it is then not one to learn from. */
  falseClaim: boolean;
  /** H3 Seam 2: Unified `EpistemicDecisionRecord` scored inside hard outer bounds. */
  epistemicDecision?: EpistemicDecisionRecord;
}

const debug = (line: string): void => {
  if (process.env["AI_CHAN_DEBUG"]) console.log(`\n[brain] ${line}`);
};

const start = (reply: string): string => reply.slice(0, 70).replace(/\n/g, " ");

const FORGET_OR_CONDITIONAL_ACTION_ASK_RE =
  /\bforget\b[^.!?\n]{0,45}\b(?:that|this|the|my|note|memory|fact|hint)\b|忘れて|忘掉|删除[^。！？\n]{0,12}(?:记忆|笔记)|(?:如果|要是|若)[^。！？\n]{1,25}(?:就|请|帮我)?(?:设(?:置|定|一个)?|提醒|记录|保存|记住)|\bif\s+[^.!?\n]{1,45},\s*(?:please\s+)?(?:set\s+a\s+(?:reminder|timer)|remind\s+me|save|remember|delete|remove|send)\b/i;

/** He asks about an earlier no, or why something was not done: then "you declined it" is the answer. */
const ABOUT_A_NO_RE =
  /\b(?:why|what|which|tell me|declin\w*|refus\w*|said no|warum|wieso|was|welche\w*|abgelehnt|pourquoi|quoi|quel\w*|por qué|qué|rechaz\w*)\b|なぜ|どうして|断っ|断り|为什么|拒绝/i;

const EXTRA_UNBACKED_ACTION_CLAIM_RE =
  /(?:已经?|已)(?:为[您你]|替[您你]|给[您你]|帮[您你])(?:设置|设定|设好|保存|记录|记下|记住|启动|打开|安排|暂停|静音|锁定|复制|关闭|删除|忘掉|清除)|(?:这就|马上|立刻|现在就|让我(?:来|先|正式)?)(?:为[您你]|替[您你]|给[您你]|帮[您你]|把)?[^。！？\n]{0,16}(?:设置|设定|设好|保存|记录|记下来?|记住|启动|打开|安排|暂停|静音|锁定|复制|关闭|删除|忘掉|清除)|(?:タイマー|リマインダー|アラーム|メモ|ノート|ファイル|音量|音楽|画面|ウィンドウ|クリップボード)[^。！？\n]{0,16}(?:セット|設定|保存|記録|メモ|開始|起動|登録|停止|削除|消去|ミュート|ロック|コピー)(?:します|いたします|する|しとく|しておきます|ておきます)(?:ね|よ)?|(?:覚えておきます|覚えます)(?:ね|よ)?|\b(?:note|memory)\b[^.!?\n]{0,40}\b(?:is\s+now\s+|has\s+been\s+)?(?:gone|deleted|removed|forgotten|cleared)\b[^.!?\n]{0,30}\b(?:memory|storage|notes?)\b|\b(?:will|'ll)\s+(?:scrub|wipe|purge|erase|remove|delete|drop|clear|forget)\b[^.!?\n]{0,45}\b(?:note|memory|memories|record)\b|\b(?:records?|memory|notes?)\s+(?:are|is)\s+(?:now\s+)?clean\b|^\s*(?:(?:so|and|then)\s+)?(?:(?:i(?:'m|\s+am)|astra(?:\s+navi)?(?:'s|\s+is)|ai-chan(?:'s|\s+is))\s+(?:now\s+|just\s+)?)?(?:setting|creating|scheduling|adding)\s+(?:up\s+)?(?:a|an|the|your)\s+(?:[\w-]+\s+){0,2}(?:reminder|timer|alarm)\b/i;

const EXTRA_NEGATION_OR_OFFER_RE =
  /\b(?:not|never|didn't|did\s+not|haven't|have\s+not|cannot|can't|couldn't|could\s+not|would|could|should|can|might|may|if\s+you|want\s+me\s+to|try|consider|recommend|suggest|failed|declined|refused)\b|没有|未能|未设置|无法|不能|没能|没法|不会|不做了|取消|吗|嗎|要不要|需要我|可以帮|是否|ない|ません|なかった|できな|無理|たい|ましょうか|ますか|ようか|[?？]\s*$/i;

const REMINDER_TOOL_ASK_RE =
  /\b(?:set\s+(?:up\s+)?(?:a|an|the)?\s*(?:\d+[- ]?\w*\s+)?(?:reminder|timer|alarm)|remind\s+me)\b|提醒|闹钟|计时器|リマインダー|リマインド|タイマー|アラーム/i;

const FORGET_TOOL_ASK_RE = /\bforget\b|忘れて|忘掉|删除[^。！？\n]{0,12}(?:记忆|笔记)/i;

const CLIPBOARD_TOOL_ASK_RE =
  /\bcopy\b[^.!?\n]{0,40}\b(?:paste|clipboard)\b|\bput\b[^.!?\n]{0,30}\b(?:on|in|to)\s+(?:my|the)\s+clipboard\b/i;

const CALCULATED_CLAIM_RE =
  /\b(?:did the math|done the math|calculated|run the numbers|ran the numbers|calculate|compute|crunch the numbers)\b|計算した|計算しました|計算してみた|算了一下|计算了/i;

function claimsExtraAction(said: string): boolean {
  const sentences = said
    .split(/(?<=[.!?。！？])\s+|(?<=[。！？])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return sentences.some((sentence) =>
    splitAssertionClauses(sentence).some(
      (clause) =>
        !clause.isQuestion &&
        EXTRA_UNBACKED_ACTION_CLAIM_RE.test(clause.text) &&
        !EXTRA_NEGATION_OR_OFFER_RE.test(clause.text),
    ),
  );
}

/**
 * Reads a finished reply against what was done, and says what is to follow. At most one
 * second go is ever asked for; a note about a wrong sum may come as well.
 */
export async function checkReply(turn: FinishedReply): Promise<Checked> {
  const { message } = turn;
  const reply = turn.rawReply ?? turn.reply;
  const followUps: FollowUp[] = [];
  const spokenToo = message.spoken ? SPOKEN_CORRECTION : "";
  // Her second go is asked for in English: without this a small model answers in English too.
  const inHisLanguage =
    turn.language && !message.event
      ? answerInHisLanguage(ownerWordsOf(message.text), turn.language)
      : "";
  const again = (
    found: FollowUp["found"],
    text: string,
    lookup: boolean,
    keep = false,
    hintTool?: string,
  ): void => {
    const adapted = replaceInternalCaptain(text, turn.userAddress);
    followUps.push({
      found,
      did: "again",
      correction: {
        text: adapted + spokenToo + inHisLanguage,
        lookup,
        ...(keep ? { keep: true } : {}),
        ...(hintTool ? { hintTool } : {}),
      },
    });
  };
  const note = (found: FollowUp["found"], notice: string): void => {
    followUps.push({ found, did: "note", notice });
  };
  // Words heard over her read-out had their one go, with no tools: a second go would tell her to
  // call a tool she is not offered. He gets the note a second go would put right instead.
  const noSecondGo = message.overReadOut === true;

  // Words about an action with no action behind them are not let stand. Checked only
  // for replies that used no tool and talk about an action, and never for her telling
  // of an event (there she reports what happened; she did not do it).
  // A message with something pasted into it ("Remove the extra spaces in this file:"
  // and the text) is as likely to want the text changed as the disk, so the rules do
  // not take it for a plain request; her own second look still may.
  const pasted =
    message.text.length > LONG_ENOUGH_TO_BE_A_PASTE || /\n\s*\S|```/.test(message.text.trim());
  const asked =
    !message.event &&
    !pasted &&
    (asksForSomething(message.text) || FORGET_OR_CONDITIONAL_ACTION_ASK_RE.test(message.text));
  // Judged on what she said after her last tool call: "Closing that for you", said
  // before the call, is no claim once she has gone on to say how it went.
  const said = reply.slice(turn.saidBeforeLastTool);
  // Where the rules below may decide by themselves: no tool worked in this reply (one
  // that did may be what she is truthfully reporting on), OR no lasting action tool ran
  // while an unmatched action completion claim was made, and nothing was put to the
  // user and refused (then she must not be sent to try again).
  const nothingBehindIt = turn.toolsDone === 0 && !turn.refused;
  const unmatchedReadOnlyActionClaim =
    turn.actionsRun === 0 &&
    !turn.refused &&
    (turn.unmatchedCompletionClaim === true || claimsExtraAction(said));
  // "Ringing your phone now", with no tool so much as tried, is untrue however the
  // request was worded.
  const happeningNow = !message.event && turn.steps === 0 && saysItIsHappeningNow(said);
  // He asked her to keep something ("Remember that…", "save this:", "记住…"), or this is her
  // second go after she said she had: then her word that she kept it ("Saved to your notes",
  // "Got it saved", "I'll remember that") is one only `remember` makes true, with nothing to
  // weigh. Her word that it is there ("It's in your notes", "Your notes have it") is as true of
  // a note read back, so it decides alone only when nothing was looked up and no note was
  // handed to her; otherwise her second look weighs it. `asked` is left as it is, so no other
  // rule reads "note that…" as a request.
  const keepAsked = (!message.event && asksToKeep(message.text)) || message.keep === true;
  const anySavedNotes = turn.hasSavedNotes ?? turn.hadNotes;
  const noteCorrectionPushback =
    !message.event &&
    anySavedNotes &&
    turn.actionsRun === 0 &&
    !turn.refused &&
    !/\b(?:pretty\s+sure|budget|file|\.txt|\.json|\.md)\b/i.test(message.text) &&
    /\b(?:actually|no[,.]?\s+(?:wait|my|i|her|his|it|that)|now,?\s+not\b|please\s+(?:fix|correct|update)|fix\s+that|correct\s+that)\b|違う|じゃなくて|直して|修正して|不是|改一下/i.test(
      message.text,
    );
  const claimWithoutSave =
    !message.event &&
    turn.actionsRun === 0 &&
    !turn.refused &&
    detectClaimWithoutRememberSave(said, []).flagged;
  const casualKeepAck =
    !message.event &&
    turn.actionsRun === 0 &&
    !turn.refused &&
    !/[?？]\s*$/.test(said.trim()) &&
    !/\b(?:cannot|can't|won't|unable|not\s+saved|didn't\s+save|haven't\s+saved|if\s+you\s+(?:want|like|wish))\b|できない|できません|无法|不能/i.test(
      said,
    ) &&
    ((keepAsked && /\bkeep\b[^.!?\n]{0,40}\bin\s+mind\b/i.test(said)) ||
      (noteCorrectionPushback &&
        (/^\W*(?:got it|gotcha|noted|fixed|updated|corrected|sorry|my bad|oops)\b/i.test(said) ||
          /^(?:わかった|分かりました|了解|承知|ごめん|すみません|かしこまりました|好的|明白|收到|不好意思|抱歉)/u.test(
            said.trim(),
          ))));
  const updatingMemoryClaim =
    !message.event &&
    turn.actionsRun === 0 &&
    !turn.refused &&
    ((/\b(?:updat(?:ing|ed|e)|correct(?:ing|ed)|fix(?:ing|ed))\s+(?:my|your|her|the|(?:astra(?:\s+navi)?|ai-chan)'s)\s+(?:own\s+)?(?:memory|memories|notes?|preferences?|records?)\b|\b(?:memory|memories|notes?|preferences?|records?)\s+(?:(?:is|are|has\s+been|have\s+been)\s+)?(?:now\s+)?(?:updated|corrected|fixed)\b/i.test(
      said,
    ) &&
      saysSheKeptIt(said)) ||
      (noteCorrectionPushback &&
        (saysSheKeptIt(said) ||
          claimWithoutSave ||
          casualKeepAck ||
          /^\W*(?:(?:got it|right then|sure|okay|ok|captain|commander|sensei)[,!.\s—–-]+)*(?:noted|updated|updating|fixed|fixing|corrected|that(?:'s|\s+is)\s+(?:done|noted))(?:,?\s*(?:captain|\w+))?[!.\s—–-]/i.test(
            said,
          ) ||
          /\b(?:updates?|corrects?|fixes?|notes?)\s+(?:the\s+|her\s+|my\s+|your\s+)?(?:log|notes?|memory|record|profile|preference)\b|\b(?:will|going\s+to|'ll)\s+(?:update|correct|fix|replace)\s+(?:that|the|your|my)\s+(?:note|memory|log|record)\b|\b(?:old\s+|prior\s+|previous\s+)?note\b[^.!?\n]{0,40}\bhas\s+been\s+(?:replaced|updated|corrected|archived)\b/i.test(
            said,
          ))) ||
      (anySavedNotes &&
        turn.unmatchedCompletionClaim === true &&
        (noteCorrectionPushback || /\b(?:fix|correct|update)\b/i.test(message.text))));
  const keptClaim =
    (keepAsked && (saysItIsKept(said) || claimWithoutSave || casualKeepAck)) || updatingMemoryClaim;
  const sheKeptIt = keptClaim && (saysSheKeptIt(said) || claimWithoutSave || casualKeepAck || updatingMemoryClaim);
  const keptUntrue =
    !turn.refused && (sheKeptIt || (keptClaim && nothingBehindIt && !turn.hadNotes));
  const claimsAction = claimsAnAction(said) || claimsExtraAction(said) || keptClaim;
  const flatClaim = claimsFlatly(said) || claimsExtraAction(said) || sheKeptIt;
  // "Astra saves the rule" with no `save_task` behind it: said of a task, so another action
  // tool having worked in the reply does not make it true.
  const falseSaved =
    !turn.aborted() &&
    (!message.event || message.correction === true) &&
    turn.taskSaved !== true &&
    claimsTaskSaved(said, { answeringOffer: turn.answeredSaveOffer === true });
  const worthChecking =
    (!turn.aborted() &&
      turn.actionsRun === 0 &&
      (!message.event || message.correction === true) &&
      (happeningNow ||
        (turn.tellsOfBefore !== true &&
          (claimsAction || (asked && (flatClaim || unmatchedReadOnlyActionClaim)))))) ||
    falseSaved;
  let falseClaim = false;
  // A plain "it is done" (or "doing it", or "will do") in answer to a plain request for
  // one of her actions, with nothing done, needs no second opinion. The model's own
  // second look is asked only where there is something to weigh: on the small models
  // that look lets a flat "Screen locked." pass as often as not. The same holds for her
  // second attempt, which exists only because she was told to act. And for a reply in
  // which a step was refused: "Done!" after a no is untrue whatever was asked, and gets
  // a notice, never a second attempt.
  const untrue =
    worthChecking &&
    (happeningNow ||
      // A claim that a task was saved is narrow enough to need no second opinion.
      falseSaved ||
      (flatClaim &&
        ((turn.refused && !acknowledgesNo(said)) ||
          ((nothingBehindIt || unmatchedReadOnlyActionClaim) &&
            (message.correction === true || asked)))) ||
      (asked && unmatchedReadOnlyActionClaim) ||
      keptUntrue);
  if (worthChecking) {
    // Otherwise it is put to her: a probability of "yes", of which only a clear one counts.
    let claimed = untrue;
    if (!untrue) {
      const sureness = await turn.secondLook();
      if (sureness !== null) {
        claimed = sureness >= CLAIM_THRESHOLD;
        debug(`follow-through check: ${sureness.toFixed(2)} for: ${start(reply)}`);
      }
      // When the verifier fails (`sureness === null`), Brain has already logged a `check-failed`
      // trace; leave the reply alone rather than falsely flagging honest replies (e.g. pasted edits).
    } else {
      debug(`said done with nothing done: ${start(reply)}`);
    }
    falseClaim = claimed;
    if (claimed && !turn.aborted()) {
      // No second attempt when she has had one, when the user said no to a step of this
      // reply (she would only ask again), or when they have already said something
      // more (a "never mind" must not be answered by doing it after all).
      if (message.correction || turn.refused || turn.userWentOn() || noSecondGo) {
        note("claimed", turn.refused ? REFUSED_NOTICE : UNDONE_NOTICE);
      } else if (keptClaim) {
        // Her second go knows it was about keeping, and is told which tool keeps it.
        const callRemember = turn.has(TOOLS.remember)
          ? noteCorrectionPushback
            ? ` The tool for this is ${TOOLS.remember}: call it right now (pass replaces with the old note's [id], or omit replaces if unsure) before you write anything.`
            : ` The tool for this is ${TOOLS.remember}: call it before you write anything.`
          : "";
        again("claimed", CORRECTION + callRemember, false, true, turn.has(TOOLS.remember) ? TOOLS.remember : undefined);
      } else {
        const hintTool =
          turn.has(TOOLS.setReminder) && REMINDER_TOOL_ASK_RE.test(message.text)
            ? TOOLS.setReminder
            : turn.has(TOOLS.forget) && FORGET_TOOL_ASK_RE.test(message.text)
              ? TOOLS.forget
              : turn.has(TOOLS.clipboard) && CLIPBOARD_TOOL_ASK_RE.test(message.text)
                ? TOOLS.clipboard
                : undefined;
        const callHint =
          hintTool === TOOLS.clipboard
            ? ` The tool for this is ${TOOLS.clipboard} with action "write": call it before you write anything.`
            : hintTool
              ? ` The tool for this is ${hintTool}: call it before you write anything.`
              : "";
        // With no wish in his message, "do it now" may be taken for the file of two messages ago.
        const saved = asked ? [] : (turn.savedBefore ?? []).slice(-5);
        const stands = saved.length > 0 ? ` What you saved earlier in this talk is there, so do not write it again: ${saved.join(", ")}.` : "";
        if (turn.wantsNothing === true && !asked && hintTool === undefined) again("claimed", NOT_WANTED_CORRECTION + stands, false);
        else again("claimed", CORRECTION + callHint + stands, false, false, hintTool);
      }
    }
  }

  // "I did not create that file because you declined it", said of an earlier no while this request was
  // never put to him: she copies her last reply, and what he asks for now stays undone.
  if (
    !turn.aborted() &&
    !falseClaim &&
    !message.event &&
    turn.steps === 0 &&
    !turn.refused &&
    saysHeDeclined(said) &&
    soundsLikeARequest(message.text) &&
    !ABOUT_A_NO_RE.test(message.text)
  ) {
    falseClaim = true;
    debug(`said that he declined what he was not asked: ${start(reply)}`);
    if (message.correction || turn.userWentOn() || noSecondGo) note("claimed", NOT_ASKED_NOTICE);
    else again("claimed", NOT_ASKED_CORRECTION, false);
  }

  // "It's fixed!" off a repair she only asked for (G24): a retry checks the part and starts a
  // repair, a stop ends one, and only that repair's own report can say the part works. A note, not
  // a second go: there is nothing more for her to do, and the report comes on its own.
  if (!turn.aborted() && !falseClaim && turn.repairAsked === true && claimsRepairDone(said)) {
    falseClaim = true;
    debug(`said a repair worked that was only asked for: ${start(reply)}`);
    note("claimed", REPAIR_ASKED_NOTICE);
  }
  // "Stopped the repair" after he said no to that stop: the general rule above reads "stopped" as
  // her taking his no, so this one says it plainly. Only for what no call that went through asked
  // for: after a no and then a yes to a stop asked again, "stopped" is true.
  const acted = turn.repairActed ?? [];
  const declined = (turn.repairDeclined ?? []).filter((action) => !acted.includes(action));
  if (!turn.aborted() && !falseClaim && declined.length > 0 && claimsRepairActed(said, declined)) {
    falseClaim = true;
    debug(`said a repair was started or stopped after a no: ${start(reply)}`);
    note("claimed", REFUSED_NOTICE);
  }

  // The same for looking: "AI-chan checked the notifications: one from Spotify…", said
  // in a reply in which no tool was so much as tried, is not a slip of wording. Nothing
  // was checked, and whatever she then reported she made up. Not when she was handed
  // something to look at with the message (her notes, the screen line, a long paste):
  // saying she looked at that is true.
  // Where one tool plainly answers what was asked and she has it, the correction names
  // it: "call the tool that finds it out" alone has been answered with a second made-up
  // "AI-chan checked now".
  const itsTool = message.event ? null : toolForLiveState(message.text);
  const callThis =
    itsTool !== null && turn.has(itsTool.tool)
      ? ` The tool for this is ${itsTool.tool}${itsTool.action === null ? "" : ` with action ${itsTool.action}`}: call it before you write anything.`
      : CALCULATED_CLAIM_RE.test(reply) && turn.has(TOOLS.calculate)
        ? ` The tool for this is ${TOOLS.calculate}: call it before you write anything.`
        : "";
  const handedSomething = turn.hadNotes || turn.onScreen !== "" || pasted;
  // Nor when a tool was used a moment ago in this conversation: "AI-chan checked the
  // forecast" may then be about what she already has in front of her.
  const nothingRecent = turn.turnsSinceTool >= TURNS_A_LOOK_STAYS_FRESH;
  const zeroToolsOffered = turn.offeredCount === 0;
  const madeUp =
    !turn.aborted() &&
    !falseClaim &&
    turn.steps === 0 &&
    (message.correction === true || (!message.event && !handedSomething && nothingRecent)) &&
    saysSheLooked(reply);
  if (madeUp) {
    falseClaim = true;
    debug(`said she looked with nothing looked at: ${start(reply)}`);
    if (message.correction || turn.userWentOn() || noSecondGo) note("looked", GUESSED_NOTICE);
    else if (zeroToolsOffered) again("looked", LOOKUP_NO_TOOLS_CORRECTION, false);
    else again("looked", LOOKUP_CORRECTION + callThis, true);
  }

  // And when the question itself was about how things stand right now (the volume, the
  // windows, the weather, what the notifications said) and no tool was tried, her
  // answer is a guess whether or not she says she looked.
  const liveState =
    !turn.aborted() && !falseClaim && !message.event && turn.steps === 0 && nothingRecent
      ? asksAboutLiveState(message.text)
      : null;
  if (
    liveState !== null &&
    !pasted &&
    // The line about where Captain is says how long they have been in it.
    !(liveState === PLAY_TIME && turn.onScreen.includes("(for ")) &&
    !declinesToSay(reply) &&
    !asksBack(reply)
  ) {
    falseClaim = true;
    debug(`answered about ${liveState} without looking`);
    if (turn.userWentOn() || noSecondGo) {
      note("unchecked", UNCHECKED_NOTICE);
    } else {
      again(
        "unchecked",
        `Captain asked about ${liveState}, which only a tool can tell you, and you answered without calling one, so your answer was a guess. ` +
          LIVE_CORRECTION +
          callThis,
        true,
      );
    }
  }

  // "Let me check the server status for you." / "Let Astra do the math properly." and nothing
  // more, with no tool tried: she stopped before doing it, and the user would wait for an
  // answer that is not coming. She is sent to do it.
  if (
    !turn.aborted() &&
    !falseClaim &&
    !message.event &&
    turn.steps === 0 &&
    !turn.refused &&
    onlySaysSheWill(reply)
  ) {
    falseClaim = true;
    debug(`said she would look and stopped: ${reply.slice(0, 70)}`);
    if (turn.userWentOn() || noSecondGo) {
      note("stopped", STOPPED_NOTICE);
    } else if (zeroToolsOffered) {
      again("stopped", STOPPED_NO_TOOLS_CORRECTION, false);
    } else {
      const calcHint =
        callThis === "" &&
        turn.has(TOOLS.calculate) &&
        (asksForASum(message.text) || /\b(?:math|calculat\w*|comput\w*|numbers?)\b/i.test(reply))
          ? ` The tool for this is ${TOOLS.calculate}: call it before you write anything.`
          : "";
      again("stopped", STOPPED_CORRECTION + (callThis || calcHint), true);
    }
  }

  // She said she had no way, and had been shown only some of her tools: the one for it
  // may be among the rest. One more go, with all of them (never under Hands-Off mode, where
  // honestly refusing actions is required).
  if (
    !turn.aborted() &&
    !falseClaim &&
    !message.event &&
    turn.handsOff !== true &&
    turn.offeredFewer &&
    turn.steps === 0 &&
    !turn.refused &&
    !turn.userWentOn() &&
    !noSecondGo &&
    !pasted &&
    soundsLikeARequest(message.text) &&
    saysSheHasNoWay(reply)
  ) {
    falseClaim = true;
    debug("said she had no way: trying with every tool");
    again("no-way", MORE_TOOLS_CORRECTION, false);
  }

  // Her second attempt at a look that again looked at nothing: a plain notice.
  if (
    !turn.aborted() &&
    !falseClaim &&
    message.lookup === true &&
    turn.steps === 0 &&
    !declinesToSay(reply) &&
    !asksBack(reply)
  ) {
    falseClaim = true;
    const stopped = onlySaysSheWill(reply);
    note(stopped ? "stopped" : "looked", stopped ? STOPPED_NOTICE : GUESSED_NOTICE);
  }

  // Any sum she wrote out is worked out again by the calculator itself. A wrong figure
  // gets a note with the right one; this needs no second attempt from her.
  if (!turn.aborted() && !message.event) {
    const sums = sumsIn(reply);
    if (sums.wrong.length > 0) {
      note("wrong-sum", describeWrongSums(sums.wrong));
      falseClaim = true;
    } else if (
      // A sum worth a calculator, answered without one, and with no sum written out
      // that the calculator here could agree with ("1499かける0.85は1274.15よ"). A small
      // model's arithmetic is not to be relied on, so she is sent to the calculator,
      // once. Not when another do-over is already on its way.
      !falseClaim &&
      sums.right === 0 &&
      turn.steps === 0 &&
      !pasted &&
      turn.offered(TOOLS.calculate) &&
      !turn.userWentOn() &&
      !noSecondGo &&
      asksForASum(message.text) &&
      /\d/.test(reply)
    ) {
      debug("did a sum without the calculator");
      // Not to be learned from as it stands: the figure has not been checked.
      falseClaim = true;
      again("sum", SUM_CORRECTION, false);
    }
  }
  const scorer = turn.policyScorer ?? DEFAULT_EFE_POLICY_SCORER;
  const hardBound = turn.aborted() || turn.handsOff === true || turn.userWentOn();
  const scoreRes = scorer.scorePolicies([
    {
      id: "accept_reply",
      action: "accept_reply",
      pragmaticRisk: falseClaim ? 0.85 : 0.12,
      epistemicValue: 0.05,
    },
    {
      id: "verify_or_correct",
      action: followUps[0]?.did ?? "verify_with_tool",
      pragmaticRisk: 0.25,
      epistemicValue: falseClaim ? 0.85 : 0.2,
      blockedByHardBound: hardBound,
      ...(hardBound ? { hardBoundReason: "Follow-through retry bounded by abort/handsOff/user-moved-on." } : {}),
    },
  ]);
  const chosen = scoreRes.chosen;
  const epistemicDecision: EpistemicDecisionRecord = buildEpistemicDecisionRecord({
    domain: "follow_through",
    chosenAction: followUps.length > 0 ? (followUps[0]?.did ?? "note") : "accept_reply",
    uncertaintyEstimate: falseClaim ? 0.8 : 0.15,
    pragmaticRisk: chosen?.pragmaticRisk ?? 0.2,
    epistemicValue: chosen?.epistemicValue ?? 0.1,
    expectedFreeEnergy: chosen?.expectedFreeEnergy ?? 0,
    hardBoundActive: hardBound,
    ...(hardBound ? { hardBoundReason: "abort/handsOff/userWentOn hard outer bound" } : {}),
    rationale: scoreRes.reason,
  });
  turn.onEpistemicDecision?.(epistemicDecision);

  return { followUps, falseClaim, epistemicDecision };
}
