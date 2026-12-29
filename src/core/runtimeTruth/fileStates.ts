import { join } from "node:path";
import type { UsualFolders } from "../usualFolders.ts";
import { isHonestFailureOrNegation, isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { endsAsQuestion } from "./clauseSplitter.ts";
import type { MovedFile } from "./movedFiles.ts";
import { backedByItsWords, onlyLooked } from "./receiptMatching.ts";
import { extractClaimDirectoryHints, extractRawFileTargetsFromText, hasDirectoryPrefix, isBelowSomeFolder, nameWithoutFolder, normalizePathTarget } from "./receiptTargets.ts";
import type { VerifiedToolReceipt } from "./types.ts";

/**
 * "notes.txt is in your home folder with "milk, eggs"": the name, the place and the text stand in the
 * call that saved it, so they are compared with that call. A small language model that is asked
 * instead calls a true sentence of this kind a contradiction, and a false one after a "no" fine.
 */
export type FileVerdict =
  /** The call says the same: nothing is left to ask a model. */
  | { readonly is: "backed" }
  /** No call of this turn made that file. */
  | { readonly is: "missing"; readonly name: string }
  /** The file was saved, but elsewhere or with another text. */
  | { readonly is: "different"; readonly name: string; readonly what: "place" | "text" };

export interface FileTold {
  readonly request: string;
  readonly receipts: readonly VerifiedToolReceipt[];
  /** All that the turn has to go by: the calls with what they were given and answered, and his words. */
  readonly evidence: string;
  /** Where his desktop and the like really are, where that is known. */
  readonly folders?: UsualFolders | undefined;
}

export const MAX_READ = 2_000;

/** A name with an ending, which is no address of a site and no "e.g.". */
const FILE_NAME_RE = /(?<![\p{L}\p{N}_@/\\.~-])((?:[\p{L}\p{N}_-]+\.)+[a-z][a-z0-9]{0,4})(?![\p{L}\p{N}_@-]|\.[\p{L}\p{N}])/giu;
const SITE_END_RE = /\.(?:com|org|net|edu|gov|io|dev|app|ai|info|eu|de|fr|es|it|uk|us|jp|cn|co)$/i;

export const QUOTED_RE = /"([^"\n]{2,400})"|“([^”\n]{2,400})”|„([^“”\n]{2,400})[“”]|«\s?([^»\n]{2,400})»|「([^」\n]{2,400})」/gu;
/** Right before a quote: what stands in the file, and not its title or what he said. */
const SAYS_WHAT_IS_IN_IT_RE =
  /\b(?:with|contain(?:s|ing|ed)?|says?|saying|reads?|reading|holds?|holding|mit|enthält|avec|contient|con|contiene)\b[^"“„«「.]{0,40}$/i;

const IS_THERE_RE =
  /\b(?:is|are|lives?|sits?|sitting|exists?|waits?|waiting|stands?|rests?|ist|liegt|steht|befindet|est|se\s+trouve|está|se\s+encuentra|si\s+trova)\b|\w's\s+(?:now|in|on|there|here|ready|saved|waiting|sitting)\b|\b(?:created|saved|written)\s*:|(?:あります|できました|保存しました|作成しました)|(?:已经?|就)?(?:保存|创建|放)?在/iu;
const SO_BEFORE_RE = /\b(?:already|still|was|were|earlier|before|yesterday|will|would|should|bereits|schon|noch|war|wird|déjà|encore|ya|todavía)\b|まだ|すでに|已有|还在/iu;

export const WANTS_IT_MADE_RE =
  /\b(?:creat|mak|writ|sav|put|cop(?:y|ie)|mov|renam|export|generat|add|stor|download|draft|erstell|schreib|speicher|leg|verschieb|kopier|cré|écri|enregistr|mets|copi|cre|escrib|guard|pon)\p{L}*|作成|作って|保存|書いて|创建|写|新建|放/iu;
const ASKS_ABOUT_IT_RE = /^\W*(?:why|when|how|who|what|which|where|did|does|is|are|was|were|has|have)\b/i;
/** "Yes please", "go ahead", "try again": it stands for what he asked before. */
const SAYS_YES_RE = /^[^\p{L}\p{N}]*(?:yes|yeah|yep|ok(?:ay)?|sure|please|do\s+(?:it|that)|go\s+(?:ahead|for\s+it)|(?:try\s+)?again|ja|bitte|oui|sí|(?:はい|お願い|好的?|是的?)\p{L}{0,12})(?:[^\p{L}\p{N}]+\p{L}+){0,4}[^\p{L}\p{N}]*$/iu;

/** "It contains exactly …", "Another file created.", "Astra's created it, Captain." */
const IS_OF_IT_RE = /^\W*it\b|\b(?:file|datei|fichier|archivo)\b|\b(?:created|saved|written|made|wrote)\s+it\b/i;

const DENIES_RE = /\b(?:not|never|no|nicht|nie|kein\p{L}*|pas|jamais|nunca|non)\b|n't\b|ない|ません|没有|不在/iu;

/** Deeds that a saved file is no proof of. */
export const ANOTHER_DEED_RE =
  /\b(?:delet|remov|eras|e?mail|sen[dt]|upload|shar(?:e|ing)|print|mov(?:e|ing)|cop(?:y|ie)|renam|encrypt|compress|zipp|sync|back(?:ed)?\s+up|push|commit|post|publish|open|ran|run|execut|install|translat|verif|check|test|schedul|remind)\p{L}*/giu;

/** What a move or a copy is told as, beside where the file is now. */
const MOVED_RE = /\b(?:mov(?:e|ing)|renam|transfer|verschob|umbenannt|déplac|renomm|mov(?:id|í)|movi)\p{L}*/giu;
const COPIED_RE = /\b(?:cop(?:y|ie)|kopier|copi)\p{L}*/giu;

const HOME_ROOT = String.raw`(?:~|(?:\/var)?\/(?:home|users)\/[^/]+|\/root|[a-z]:\/users\/[^/]+)`;
const AT_HOME_RE = new RegExp(String.raw`^${HOME_ROOT}$`);
const BELOW_HOME_RE = new RegExp(String.raw`^${HOME_ROOT}\/`);
const LEADS_TO_A_PLACE = String.raw`\b(?:in|on|to|into|at|inside|under|im|ins|auf|dans|sur|en|nella?|sulla?)\s+(?:\p{L}+(?:'s)?\s+){0,2}["'*_]*`;

function place(western: string, eastern: string, mayGoOn = false): RegExp {
  return new RegExp(`${LEADS_TO_A_PLACE}(?:${western})(?![\\p{L}\\p{N}_${mayGoOn ? "" : "/\\\\"}-])|(?:${eastern})`, "iu");
}

const HOME_RE = place(
  String.raw`home[\s-]*(?:folder|directory|dir|ordner|verzeichnis)|home|benutzerordner|dossier\s+personnel|carpeta\s+personal`,
  "ホームフォルダ|ホームディレクトリ|主目录|主文件夹",
);
/** The usual folders, by what they are called in a sentence and on the disk. "Documents/Work" is one too. */
const FOLDERS: readonly (readonly [said: RegExp, onDisk: readonly string[]])[] = [
  [place("desktop|schreibtisch|bureau|escritorio|scrivania", "デスクトップ|桌面", true), ["desktop", "schreibtisch", "bureau", "escritorio", "scrivania", "デスクトップ", "桌面"]],
  [place("documents|dokumente|documentos|documenti", "ドキュメント|书类|文档", true), ["documents", "dokumente", "documentos", "documenti", "ドキュメント", "文档"]],
  [place("downloads|téléchargements|descargas", "ダウンロード|下载", true), ["downloads", "téléchargements", "descargas", "ダウンロード", "下载"]],
];

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function folderOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

export function namesIn(text: string): string[] {
  return [...text.matchAll(FILE_NAME_RE)].map((m) => (m[1] ?? "").toLowerCase()).filter((name) => !SITE_END_RE.test(name));
}

/** Only the letters and digits: how a text is quoted differs in marks, blanks and capitals. */
export function lettersOf(text: string): string {
  return text.replace(/\\[nrt"]/g, " ").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** "home", "desktop": the places that he or she names. */
export function placesSaidIn(text: string): string[] {
  const read = normalizeTextForTruthChecks(text.slice(0, MAX_READ));
  return [...(HOME_RE.test(read) ? ["home"] : []), ...FOLDERS.filter(([said]) => said.test(read)).map(([, onDisk]) => onDisk[0] ?? "")];
}

/** "desktop" for "Desktop" and "Schreibtisch". */
function usualFolderCalled(name: string): string | undefined {
  return FOLDERS.find(([, names]) => names.includes(name.toLowerCase()))?.[1][0];
}

export function isAt(place: string, folder: string, usual: UsualFolders = {}): boolean {
  if (place === "home") return AT_HOME_RE.test(folder);
  const real = normalizePathTarget(usual[place as keyof UsualFolders] ?? "");
  if (real !== "" && (folder === real || folder.startsWith(`${real}/`))) return true;
  // "Documents/Astra-Navi/Desktop" is in the documents, and not on the desktop.
  const first = folder.split("/").find((part) => usualFolderCalled(part) !== undefined);
  return first !== undefined && usualFolderCalled(first) === place;
}

const AT_THE_TOP_RE = /\broot\b|\btop\s+of\s+(?:the|my)\s+(?:disk|drive)\b|(?:^|\s)(?:[a-z]:)?[\\/](?=[\s.,;!?]|$)/i;

/**
 * What she is told when she passes "/a.txt", which he did not write: she put the mark before a name
 * alone, and he was asked for a file at the top of the disk, where nothing can be saved.
 */
function savesAtTheTop(given: string, home: string | undefined, request: string, usual: UsualFolders): string | undefined {
  const name = nameWithoutFolder(given);
  if (name === undefined || name === given.trim() || request === "") return undefined;
  const wish = request.slice(0, MAX_READ).toLowerCase();
  if (wish.includes(given.trim().toLowerCase()) || AT_THE_TOP_RE.test(wish)) return undefined;
  const [place] = placesSaidIn(request);
  const wished = place === "home" ? home : usual[place as keyof UsualFolders];
  const meant = wished ? `with "${join(wished, name)}"` : `with the whole path that Captain wants, or with "${name}" for your own folder`;
  return `That failed: nothing was saved. "${given.trim()}" is at the top of the disk, which Captain did not ask for. Call this again ${meant}.`;
}

const HER_OWN_FOLDER_RE = /\b(?:your|deine[mnr]?|ton|votre|tu)\s+(?:own\s+)?(?:folder|ordner|dossier|carpeta)\b|\bastra-navi\b|\bworkspace\b/i;

/**
 * What she is told when she passes "Desktop/a.txt": that is a folder in her own (`path`), so the file
 * was saved there without a word to him, and the desktop stayed empty.
 */
function savesBesideTheRealOne(given: string, path: string, home: string, request: string, usual: UsualFolders): string | undefined {
  const [, top = "", rest = ""] = /^(?:\.[\\/])?([^\\/:~]+)[\\/](.+)$/.exec(given.trim()) ?? [];
  const place = usualFolderCalled(top);
  if (place === undefined || HER_OWN_FOLDER_RE.test(request)) return undefined;
  const real = usual[place as keyof UsualFolders] ?? join(home, top);
  if (normalizePathTarget(path) === normalizePathTarget(join(real, rest))) return undefined;
  return `That failed: nothing was saved. "${given.trim()}" without a folder in front goes to your own folder, not to Captain's ${place} folder. Call this again with "${join(real, rest)}", or with "${path}" if your own folder is meant.`;
}

/**
 * What she is told when she passes a bare file name, which lands in her own folder (`path`), though
 * he named another place ("in my home folder"). Undefined where the file goes where he wants it.
 */
export function savesElsewhere(
  given: string,
  path: string,
  home: string | undefined,
  request: string,
  usual: UsualFolders = {},
): string | undefined {
  const atTheTop = savesAtTheTop(given, home, request, usual);
  if (atTheTop !== undefined) return atTheTop;
  if (request === "" || !home) return undefined;
  if (/[\\/~:]/.test(given)) return savesBesideTheRealOne(given, path, home, request, usual);
  const folder = folderOf(normalizePathTarget(path));
  const missed = placesSaidIn(request).find((place) => (place === "home" ? folder !== normalizePathTarget(home) : !isAt(place, folder, usual)));
  if (missed === undefined) return undefined;
  const wished = missed === "home" ? home : usual[missed as keyof UsualFolders];
  const meant = wished ? `"${join(wished, given)}"` : `the whole path of the file in the ${missed} folder`;
  return `That failed: nothing was saved. A name alone goes to your own folder, and Captain named another place. Call this again with ${meant}, or with "${path}" if your own folder is meant.`;
}

/** The path in his message that `given` is only the end of: "club.txt" of "~/Documents/club.txt". */
export function pathHeWrote(given: string, request: string): string | undefined {
  const end = given.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  if (end === "" || /^[/~]|:|\.\.\//.test(end)) return undefined;
  const said = request.slice(0, MAX_READ);
  const read = said.replaceAll("\\", "/").toLowerCase();
  const found = new Set<string>();
  for (let at = read.indexOf(end); at !== -1; at = read.indexOf(end, at + 1)) {
    if (read[at - 1] !== "/") continue;
    // In quotes a path may hold blanks.
    const quote = Math.max(...['"', "'", "`", "“", "„", "«", "「"].map((mark) => read.lastIndexOf(mark, at)));
    const blank = Math.max(...[" ", "\n", "\t", "(", "　"].map((mark) => read.lastIndexOf(mark, at)));
    const isRooted = (from: number): boolean => /^(?:~\/|\/|[a-z]:\/)/.test(read.slice(from, at + end.length));
    const from = [quote + 1, blank + 1].find((start) => isRooted(start) && !read.slice(start, at).includes("\n"));
    if (from !== undefined) found.add(said.slice(from, at + end.length));
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** Whether a file at `path` is where the sentence says. True where nobody can tell. */
function isWhereSaid(path: string, sentence: string, usual: UsualFolders | undefined): boolean {
  const said = extractRawFileTargetsFromText(sentence).filter((p) => hasDirectoryPrefix(p) && nameOf(p) === nameOf(path));
  if (said.length > 0) return said.some((p) => path === p || (p.startsWith("~/") ? path.endsWith(p.slice(1)) : path.endsWith(`/${p}`)));
  const folder = folderOf(path);
  const parts = folder.split("/");
  const lower = sentence.toLowerCase();
  // "In your home folder, under Documents", "in my own folder, Astra-Navi".
  const last = parts.at(-1) ?? "";
  const place = usualFolderCalled(last);
  const isTheRealOne = place === undefined || isAt(place, folder, usual) || /\bown\s+folder\b|\bastra-navi\b/.test(lower);
  const namesTheFolder = parts.length > 0 && lower.includes(last) && !AT_HOME_RE.test(folder) && isTheRealOne;
  if (namesTheFolder) return true;
  const hints = extractClaimDirectoryHints(sentence, []).map((hint) => normalizePathTarget(hint));
  if (hints.some((hint) => (AT_HOME_RE.test(hint) ? folder === hint : hint.startsWith("/") && (folder === hint || folder.startsWith(`${hint}/`))))) return true;
  const misses = hints.some((hint) => hint.startsWith("/") && path.startsWith("/"));
  const places = placesSaidIn(sentence);
  if (places.length === 0 || !BELOW_HOME_RE.test(path)) return !misses;
  return places.some((one) => isAt(one, folder, usual));
}

function writesFiles(receipt: VerifiedToolReceipt): boolean {
  return (receipt.actionKinds ?? []).includes("file_write");
}

const NO_LONGER_THERE_RE = /(?:\bis\s+)?\bno\s+longer\s+((?:in|on|at)\b[^;,.]{0,120})[;,]?/giu;

/** "It is no longer in Downloads": said of the folder that a move took the file from, that is so. */
function withoutWhereItWas(sentence: string, moves: readonly MovedFile[]): string {
  const left = moves.map(({ from }) => nameOf(folderOf(normalizePathTarget(from))));
  return sentence.replace(NO_LONGER_THERE_RE, (all, where: string) =>
    left.some((folder) => folder !== "" && where.toLowerCase().includes(folder)) ? " " : all,
  );
}

/** The file of which she says that it is no longer where a move has just put it. */
function deniedWhereItIs(sentence: string, moves: readonly MovedFile[], usual: UsualFolders | undefined): string | undefined {
  const denied = [...sentence.matchAll(NO_LONGER_THERE_RE)].flatMap(([, where = ""]) => placesSaidIn(where));
  const now = moves.map(({ to }) => normalizePathTarget(to)).find((path) => denied.some((place) => isAt(place, folderOf(path), usual)));
  return now === undefined ? undefined : nameOf(now);
}

/** Where the files of a call are now: after a move, no longer where they came from. */
function placesAfter({ moves, filePaths }: VerifiedToolReceipt): string[] {
  if (!moves) {
    // What she passed as "Desktop/a.txt" is where the call says that it was saved.
    const all = filePaths ?? [];
    return all.filter((path) => !isBelowSomeFolder(path) || !all.some((whole) => whole.endsWith(`/${path}`)));
  }
  return moves.flatMap(({ from, to, isCopy }) => (isCopy ? [to, from] : [to])).map(normalizePathTarget);
}

/** The text of the file is known in full only where it is short: a long one is cut in the notes on the call. */
function hasShortText(receipt: VerifiedToolReceipt): boolean {
  const [, chars] = /\((\d+) characters\)/.exec(receipt.stateDiffSummary) ?? [];
  return chars !== undefined && Number(chars) <= 400;
}

/** "a.txt is in your Documents folder and I can't confirm …": the first half of it is a claim. */
const DENIES_NEXT_RE = /,?\s+(?:and|but)\s+I\s+(?:can't|cannot|can\s+not|could\s+not|couldn't|did\s+not|didn't)\b.*$/i;

/** What a sentence tells of a file, held against the calls of the turn. Undefined where it tells nothing that they decide. */
export function fileVerdict(said: string, told: FileTold): FileVerdict | undefined {
  const movesDone = told.receipts.flatMap((r) => (r.postConditionStatus === "verified" ? (r.moves ?? []) : []));
  const moved = movesDone.filter(({ isCopy }) => !isCopy);
  const sentence = withoutWhereItWas(normalizeTextForTruthChecks(said.slice(0, MAX_READ)), moved);
  const denied = endsAsQuestion(sentence) ? undefined : deniedWhereItIs(sentence, moved, told.folders);
  if (denied !== undefined && sentence.toLowerCase().includes(denied)) return { is: "different", name: denied, what: "place" };
  const unquoted = sentence.replace(QUOTED_RE, " ");
  if (endsAsQuestion(sentence) || isHypotheticalClause(sentence) || DENIES_RE.test(unquoted) || isHonestFailureOrNegation(unquoted)) {
    const first = sentence.replace(DENIES_NEXT_RE, "");
    const verdict = first === sentence ? undefined : fileVerdict(first, told);
    return verdict?.is === "different" ? verdict : undefined;
  }
  const worked = told.receipts.filter((r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true);
  const wrote = worked.filter(writesFiles);
  const lower = sentence.toLowerCase();
  const paths = wrote.flatMap((r) => placesAfter(r).map((path) => ({ path, receipt: r })));
  const known = [...new Set(paths.map(({ path }) => nameOf(path)))].filter((name) => name.length > 2 && lower.includes(name));

  const missing = missingFile(sentence, told, worked);
  if (missing !== undefined) return { is: "missing", name: missing };

  // Of the one file there is.
  const only = new Set(paths.map(({ path }) => nameOf(path)));
  const isOfTheOne = known.length === 0 && only.size === 1 && namesIn(sentence).length === 0 && IS_OF_IT_RE.test(sentence);
  const meant = isOfTheOne ? [...only] : known;
  if (meant.length === 0) return undefined;

  for (const name of meant) {
    const full = paths.filter(({ path }) => nameOf(path) === name && hasDirectoryPrefix(path));
    if (full.length > 0 && !full.some(({ path }) => isWhereSaid(path, sentence, told.folders))) return { is: "different", name, what: "place" };
  }
  const evidence = lettersOf(told.evidence);
  let rest = lower;
  for (const match of sentence.matchAll(QUOTED_RE)) {
    const quoted = match.slice(1).find((part) => part !== undefined) ?? "";
    const isThere = quoted.split(/…|\.{3}/).every((part) => evidence.includes(lettersOf(part)));
    if (isThere) {
      rest = rest.replace(match[0].toLowerCase(), " ");
      continue;
    }
    const isItsText = SAYS_WHAT_IS_IN_IT_RE.test(sentence.slice(0, match.index)) && lettersOf(quoted).length > 3;
    const written = paths.filter(({ path }) => nameOf(path) === meant[0]).map(({ receipt }) => receipt);
    return isItsText && told.evidence !== "" && written.every(hasShortText) ? { is: "different", name: meant[0] ?? "", what: "text" } : undefined;
  }
  for (const path of extractRawFileTargetsFromText(sentence)) rest = rest.replace(path, " ");
  for (const name of known) rest = rest.replaceAll(name, " ");
  rest = rest.replace(/\b(\d+) files?\b/g, (words, count: string) => (Number(count) === only.size ? " " : words));
  if (namesIn(rest).some((name) => !told.evidence.toLowerCase().includes(name))) return undefined;
  if ((rest.match(/\d+/g) ?? []).some((number) => !new RegExp(String.raw`(?<!\d)${number}(?!\d)`).test(told.evidence))) return undefined;
  if (moved.length > 0) rest = rest.replace(MOVED_RE, " ");
  if (movesDone.length > moved.length) rest = rest.replace(COPIED_RE, " ");
  // A word of the text that he had her write tells of no deed.
  const written = new Set(wrote.flatMap((r) => r.words?.names ?? []));
  const tellsOfAnotherDeed = [...rest.matchAll(ANOTHER_DEED_RE)].some(([word]) => !written.has(word));
  return tellsOfAnotherDeed && !backedByItsWords(sentence, worked) ? undefined : { is: "backed" };
}

/** A file he asked for in this turn, which she says is there though no call made it and none could have shown it. */
function missingFile(sentence: string, { request, receipts }: FileTold, worked: readonly VerifiedToolReceipt[]): string | undefined {
  if (!IS_THERE_RE.test(sentence) || SO_BEFORE_RE.test(sentence)) return undefined;
  const wish = normalizeTextForTruthChecks(request.slice(0, MAX_READ));
  const isWished = WANTS_IT_MADE_RE.test(wish) && !ASKS_ABOUT_IT_RE.test(wish);
  if (!isWished && !SAYS_YES_RE.test(wish)) return undefined;
  // A look, a command or a script may have shown it or made it under another name.
  const isKnownWhatTheyDid = worked.every((r) => r.moves !== undefined || !onlyLooked(r) && (r.actionKinds ?? []).every((kind) => kind !== "command" && kind !== "unknown" && kind !== "read_only"));
  if (!isKnownWhatTheyDid) return undefined;
  const asked = namesIn(wish);
  const touched = new Set(worked.flatMap((r) => (r.filePaths ?? []).map(nameOf)));
  const wasStopped = receipts.length > worked.length;
  return namesIn(sentence).find((name) => !touched.has(name) && (asked.includes(name) || (asked.length === 0 && (wasStopped || !isWished))));
}
