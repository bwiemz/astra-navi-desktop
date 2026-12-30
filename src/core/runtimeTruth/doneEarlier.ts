import { asksForSomething, asksToKeep, soundsLikeARequest } from "../claims.ts";
import { type EarlierTurn, nameOfFile, type TalkFile, type TalkFiles } from "../talkFiles.ts";
import { normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { onlyAsksAboutBefore } from "./earlierFiles.ts";
import { MAX_READ, namesIn, WANTS_IT_MADE_RE } from "./fileStates.ts";
import { buildToolReceiptsFromCalls } from "./receiptEvidence.ts";
import { inferReceiptActionKinds, onlyLooked } from "./receiptMatching.ts";
import { isSaidOf } from "./savedAfterAll.ts";
import type { ReceiptActionKind, VerifiedToolReceipt } from "./types.ts";
import { asksIfItIsThere, isSortOfText, thingAskedAbout } from "./whatHeAsksAbout.ts";

/**
 * "Did you save it, and how long is it?", one message after she saved the summary. The turn itself
 * has no call that saved anything, so her "Yes, Astra saved it." was cut, and she was told that
 * "nothing actually happened. Put it right now". She wrote the file once more, with dates she made
 * up. So the calls that he asks about back the answer as they did right after they were made.
 */

const asksOnlyWhatWas = (request: string): boolean => onlyAsksAboutBefore(request) || asksIfItIsThere(request);

/** Whether his message is thanks or praise and nothing else. */
const ONLY_THANKS_RE =
  /^(?:[^\p{L}]*(?:thanks?|thank\s+you|thx|ty|cheers|ok(?:ay)?|great|good|nice|perfect|wonderful|awesome|cool|lovely|excellent|super|well\s+done|(?:good|great)\s+(?:job|work|night|morning|evening)|so\s+much|very\s+much|a\s+lot|many|that's|that\s+is|it|all|for\s+(?:that|it|now|the\s+help)|captain|astra(?:\s+navi)?|navi|danke(?:\s*schön)?|vielen\s+dank|dir|sehr|gut|toll|prima|merci(?:\s+beaucoup)?|parfait|gracias|muchas|perfecto|bien)(?!\p{L}))+[^\p{L}]*$/iu;

/** Whether his message wants nothing to be done now: then "it is saved" can only mean what was done before. */
export function asksForNoDeed(request: string): boolean {
  if (asksOnlyWhatWas(request)) return true;
  const said = normalizeTextForTruthChecks(request.slice(0, MAX_READ)).trim();
  if (ONLY_THANKS_RE.test(said)) return true;
  return /[?？]$/.test(said) && !WANTS_IT_MADE_RE.test(said) && !asksForSomething(said) && !asksToKeep(said) && !soundsLikeARequest(said);
}

const known = new WeakMap<EarlierTurn, readonly VerifiedToolReceipt[]>();
function receiptsOf(turn: EarlierTurn): readonly VerifiedToolReceipt[] {
  const receipts = known.get(turn) ?? buildToolReceiptsFromCalls(turn.calls);
  known.set(turn, receipts);
  return receipts;
}

const deedsOf = (turn: EarlierTurn): VerifiedToolReceipt[] => receiptsOf(turn).filter((one) => !onlyLooked(one));
const isDone = (one: VerifiedToolReceipt): boolean => one.callOutcome === "done" && one.postConditionStatus === "verified";
const wasDeclined = (one: VerifiedToolReceipt): boolean => one.callOutcome === "declined" || one.callOutcome === "refused";

/** Which deeds a word stands for, and what else such a thing is called. */
const DEEDS: readonly { readonly verb: RegExp; readonly thing: RegExp; readonly kinds: readonly ReceiptActionKind[] }[] = [
  { verb: /(?<!\p{L})(?:sav|stor|writ|wrote|creat|made|speicher|gespeichert|gesichert|erstell|angelegt|enregistr|sauvegard|cré|guard|cread)\p{L}*/iu, thing: /^(?:files?|datei|fichier|archivo)$/i, kinds: ["file_write", "note_save"] },
  { verb: /(?<!\p{L})(?:remember|not(?:ed|iert)|gemerkt|retenu|noté|apuntad)\p{L}*/iu, thing: /^(?:notes?|memory|memories|notiz|recuerdo)$/i, kinds: ["note_save"] },
  { verb: /(?<!\p{L})(?:set|remind\p{L}*|gestellt|eingestellt|réglé|puesto|programad\p{L}*)(?!\p{L})/iu, thing: /^(?:reminders?|timers?|alarms?|erinnerung|wecker|rappel|minuteur|recordatorio|alarma)$/i, kinds: ["reminder_create"] },
  { verb: /(?<!\p{L})(?:book|schedul|enter|eingetragen)\p{L}*/iu, thing: /^(?:calendar|events?|appointments?|meetings?|entry|termin|kalender|rendez|cita)$/i, kinds: ["calendar_write"] },
  { verb: /(?<!\p{L})(?:sen[dt]|mail|emailed|gesendet|geschickt|envoyé|enviad)\p{L}*/iu, thing: /^(?:messages?|e?mails?|nachricht|courriel|mensaje|correo)$/i, kinds: ["message_send"] },
  { verb: /(?<!\p{L})(?:delet|remov|gelöscht|supprimé|borrad|eliminad)\p{L}*/iu, thing: /^$/, kinds: ["file_delete", "note_delete", "reminder_cancel"] },
];

const hasKind = (turn: EarlierTurn, kinds: readonly ReceiptActionKind[]): boolean => deedsOf(turn).some((one) => inferReceiptActionKinds(one).some((kind) => kinds.includes(kind)));

/** He wanted something made or kept there, and no call was so much as tried. */
const isWishLeftOpen = (turn: EarlierTurn): boolean =>
  !turn.isEvent && deedsOf(turn).length === 0 && !onlyAsksAboutBefore(turn.said) && (asksForSomething(turn.said) || asksToKeep(turn.said) || WANTS_IT_MADE_RE.test(turn.said));

/**
 * The turn whose deeds `text` speaks of: the one that has the thing it names, or else the last one of
 * that sort. "none" where he had only wished for it, or where no such deed was ever tried in this talk.
 */
function turnMeant(text: string, { turns = [], hasAllTurns }: TalkFiles): EarlierTurn | "none" | undefined {
  const asked = normalizeTextForTruthChecks(text.slice(0, MAX_READ));
  const names = namesIn(asked);
  const things = names.length > 0 ? names : thingAskedAbout(asked);
  const newestFirst = turns.toReversed();
  const hasThing = (turn: EarlierTurn): boolean => {
    const words = `${turn.said} ${turn.calls.map(({ tool, input }) => `${tool} ${input}`).join(" ")}`.toLowerCase();
    return things.some((thing) => words.includes(thing) || DEEDS.some((one) => one.thing.test(thing) && hasKind(turn, one.kinds)));
  };
  if (things.length > 0) {
    const itself = newestFirst.find((turn) => deedsOf(turn).length > 0 && hasThing(turn));
    if (itself !== undefined || names.length > 0 || !things.every(isSortOfText)) return itself;
  }
  const deed = DEEDS.find(({ verb }) => verb.test(asked));
  for (const turn of newestFirst) {
    if (isWishLeftOpen(turn)) return "none";
    if (deed === undefined ? deedsOf(turn).length > 0 : hasKind(turn, deed.kinds)) return turn;
  }
  return hasAllTurns === true ? "none" : undefined;
}

/** Said of a deed that came on top: the calls of before are no proof of that. */
const ONCE_MORE_RE = /(?<!\p{L})(?:again|once\s+more|anew|twice|(?:two|three)\s+times|second\s+time|another|nochmals?|noch\s+einmal|erneut|zweimal|encore|de\s+nouveau|deux\s+fois|otra\s+vez|de\s+nuevo|dos\s+veces)(?!\p{L})/iu;

/** "I saved the recipe", said of a summary: it is no word for any file of that turn. */
function isOfItsFiles(sentence: string, request: string, turn: EarlierTurn): boolean {
  const saved = deedsOf(turn).filter((one) => isDone(one) && inferReceiptActionKinds(one).includes("file_write")).flatMap((one) => one.targets ?? []);
  return saved.length === 0 || saved.some((path) => isSaidOf(sentence, path, `${request} ${turn.said}`));
}

export interface DoneEarlier {
  readonly receipts: readonly VerifiedToolReceipt[];
  /** What he had asked for then. */
  readonly request: string;
  readonly evidence: string;
}

const ALL_OF_THEM_RE = /(?<!\p{L})(?:them|they|both|all|everything|each|beide[ns]?|alle[ns]?|les\s+(?:deux|ai)|tous|toutes|los|las|ambos|todos?)(?!\p{L})/iu;

/** Whether the deeds of the turn are of the sort that the sentence tells of, and all of them where it says "them". */
function areWhatItTells(sentence: string, turn: EarlierTurn): boolean {
  const told = DEEDS.filter(({ verb }) => verb.test(sentence));
  // "I deleted it" and "I moved it", said of a file that was only written.
  const isOther = told.length === 0 ? DEEDS.some(({ kinds }) => hasKind(turn, kinds)) : !told.some(({ kinds }) => hasKind(turn, kinds));
  if (isOther) return false;
  const deeds = deedsOf(turn);
  return deeds.slice(-1).every(isDone) && (!ALL_OF_THEM_RE.test(sentence) || deeds.every(isDone));
}

/** The calls of before that `sentence`, in answer to `request`, can be speaking of. */
export function doneEarlier(sentence: string, request: string, files: TalkFiles | undefined): DoneEarlier | undefined {
  if (!files?.turns?.length || ONCE_MORE_RE.test(sentence) || !asksForNoDeed(request)) return undefined;
  const turn = turnMeant(asksOnlyWhatWas(request) ? request : sentence, files);
  if (typeof turn !== "object" || !deedsOf(turn).some(isDone) || !areWhatItTells(normalizeTextForTruthChecks(sentence), turn) || !isOfItsFiles(sentence, request, turn)) return undefined;
  return { receipts: receiptsOf(turn), request: turn.said, evidence: turn.calls.map(({ input, result }) => `${input}\n${result}`).join("\n") };
}

/**
 * Whether he only asks after something that was done earlier in this talk, or that he said no to:
 * sent back to "call the tool that does it", she would do it a second time.
 */
export function asksAfterEarlierDeed(request: string, files: TalkFiles | undefined): boolean {
  if (!files?.turns?.length || !asksOnlyWhatWas(request)) return false;
  const turn = turnMeant(request, files);
  return typeof turn === "object" && deedsOf(turn).some((one) => isDone(one) || wasDeclined(one));
}

/** Whether he asks after something that he had wished for, and that was never so much as tried. */
export const wishedForEarlier = (request: string, files: TalkFiles): boolean => asksOnlyWhatWas(request) && turnMeant(request, files) === "none";

/** Where nothing that he asks after was ever done: the file that he said no to or that failed, if there is one. */
export function neverDone(request: string, files: TalkFiles | undefined): { readonly path?: string | undefined } | undefined {
  if (!files?.turns || !asksOnlyWhatWas(request)) return undefined;
  const turn = turnMeant(request, files);
  if (turn === "none") return {};
  if (turn === undefined || deedsOf(turn).some(isDone)) return undefined;
  return { path: deedsOf(turn).flatMap((one) => one.targets ?? one.filePaths ?? [])[0] };
}

/** The one saved file that his question or her sentence is on, as the app's list has it. */
export function fileMeant(sentence: string, request: string, files: TalkFiles): TalkFile | undefined {
  const asked = normalizeTextForTruthChecks(request.slice(0, MAX_READ));
  const [said, inQuestion] = [namesIn(normalizeTextForTruthChecks(sentence.slice(0, MAX_READ))), namesIn(asked)];
  const turn = said.length > 0 || inQuestion.length > 0 || !asksForNoDeed(request) ? undefined : turnMeant(request, files);
  const saved = typeof turn === "object" ? deedsOf(turn).filter((one) => isDone(one) && inferReceiptActionKinds(one).includes("file_write")).flatMap((one) => one.targets ?? []) : [];
  const names = [...new Set(said.length > 0 ? said : inQuestion.length > 0 ? inQuestion : saved.map((path) => nameOfFile(path).toLowerCase()))];
  const [file, ...others] = names.length === 1 ? files.files.filter(({ path }) => nameOfFile(path).toLowerCase() === names[0]) : [];
  return others.length === 0 && file?.was === "saved" ? file : undefined;
}

/** Whether a deed of this kind was done in an earlier turn: "I did not save a note" would then say too much. */
export function wasDoneEarlier(kind: ReceiptActionKind, files: TalkFiles | undefined): boolean {
  return (files?.turns ?? []).some((turn) => deedsOf(turn).some((one) => isDone(one) && inferReceiptActionKinds(one).includes(kind)));
}
