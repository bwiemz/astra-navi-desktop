import { isHonestFailureOrNegation, isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";
import { splitAssertionClauses } from "./clauseSplitter.ts";
import { withoutConditions } from "./conditions.ts";
import { areOpposite, backsState, kindOfState, sameThing, statesSaidToBeMade, statesSaidToHold, tellsNews, thingOf, thingsNamedIn, thingsShownBy } from "./deviceStates.ts";
import type { UnsettledFailure } from "./receiptMatching.ts";
import { tellsItWasSoBefore } from "./reports.ts";
import type { VerifiedToolReceipt } from "./types.ts";

/**
 * "Wi-Fi is off", "the sound is muted": she can know it only from a call that brought it about or
 * showed it to her. Said in another way ("the music is off") it may be about anything, and takes
 * such a call when it follows "Done", tells news ("is off now", "the song is skipped") or answers
 * the wish for just that.
 */

const DONE_WORDS = String.raw`(?:done|okay|ok|sure(?:\s+thing)?|alright|all\s+(?:set|done|right)|got\s+it|sorted|finished|no\s+problem|of\s+course|right\s+away|as\s+(?:you\s+)?(?:asked|wished)|here\s+you\s+go|there(?:\s+(?:you|we)\s+(?:go|are))?)`;
const OPENS_WITH_DONE_RE = new RegExp(String.raw`^\W*(?:(?:done|okay|ok)\s+|${DONE_WORDS}\s*[,.!:;—–-]\s*)`, "i");
const ONLY_DONE_RE = new RegExp(String.raw`^\W*(?:${DONE_WORDS}\W*)+$`, "i");

const ASKS_FOR_A_CHANGE_RE =
  /\b(?:turn|switch|set|put|enable|disable|mute|unmute|pause|unpause|resume|stop|skip|raise|lower|change|shut|kill|make|bring|crank|silence)\b/i;
/** "Why did the Wi-Fi turn off?" wants to know something. "Can you turn it off?" wants it done. */
const ASKS_ABOUT_IT_RE = /^\W*(?:why|when|how|who|what|which|did|does|do\s+(?:i|you)|is|are|was|were|has|have)\b/i;

function wantsChanged(request: string): string[] {
  return ASKS_FOR_A_CHANGE_RE.test(request) && !ASKS_ABOUT_IT_RE.test(request) ? thingsNamedIn(request.slice(0, 2_000)) : [];
}

/** What he says is so himself, and wants no other way: "my Bluetooth is off again", "I turned the Wi-Fi off". */
function statesHeTells(request: string, wanted: readonly string[]): string[] {
  return splitAssertionClauses(withoutConditions(request.slice(0, 2_000), false))
    .flatMap(({ text, isQuestion }) =>
      isQuestion || isHypotheticalClause(text) || isHonestFailureOrNegation(text)
        ? []
        : [...statesSaidToHold(text), ...(/\b(?:i|we|he|she|they|it|somebody|someone)\b/i.test(text) ? statesSaidToBeMade(text) : [])],
    )
    .filter((state) => !wanted.includes(thingOf(state)));
}

/** Playing, running and being connected are how things are found; nobody is told them as a deed. */
const ONLY_FOUND_SO_RE = /\b(?:playing|running|connected|disconnected)\b/i;

/** "When the volume is at 80%, it can hurt": says how things are if they are so. */
const ONLY_IF_SO_RE = /^\W*(?:when(?:ever)?|once|until|as\s+(?:long|soon)\s+as)\b/i;

const ONLY_ON_A_DEVICE: ReadonlySet<string> = new Set([
  "wi-fi",
  "bluetooth",
  "airplane mode",
  "do not disturb",
  "dark mode",
  "night light",
]);
/** Many programs have some of their own, so any call that worked may have shown them. */
const NOT_ONLY_HERE: ReadonlySet<string> = new Set(["notifications", "firewall"]);
const SET_BY_SOMEBODY_RE =
  /\b(?:(?:un-?)?(?:muted|paused)(?!\s+(?:means|keeps|leaves|is|only|just)\b)|silenced|(?<!\b(?:music|song|track|playback|sound|audio)\s)stopped|enabled|disabled|(?:turned|switched)\s+o(?:n|ff)|set\s+to|at\s+\d+)\b/i;
/** "By default", "during takeoff": how it is in general, and not how it is here. */
const IN_GENERAL_RE = /\b(?:by\s+default|during|(?:in|on|at|for)\s+(?:most|many|some|every|any|airplane|flight))\b/i;

/** The things whose state the clause tells of his own device. It is read once, however many it names. */
function thingsOfHisDevice(clause: string, somethingWorked: boolean): (thing: string) => boolean {
  if (IN_GENERAL_RE.test(clause)) return () => false;
  const isSetBySomebody = !/\bplayer\b/i.test(clause) && SET_BY_SOMEBODY_RE.test(clause);
  return (thing) =>
    ONLY_ON_A_DEVICE.has(thing) ||
    (isSetBySomebody && thing !== "brightness" && thing !== "mission" && !(NOT_ONLY_HERE.has(thing) && somethingWorked));
}

/** The states a sentence claims to have been brought about; `after` is the sentence before it. */
function statesClaimedIn(
  sentence: string,
  after: string,
  wanted: readonly string[],
  somethingWorked: boolean,
): string[] {
  const opened = OPENS_WITH_DONE_RE.test(sentence) || ONLY_DONE_RE.test(after);
  return splitAssertionClauses(withoutConditions(sentence, wanted.length > 0)).flatMap(({ text, isQuestion }) => {
    if (isQuestion || isHypotheticalClause(text) || ONLY_IF_SO_RE.test(text) || isHonestFailureOrNegation(text)) return [];
    const said = [...new Set(statesSaidToHold(text))].filter((state) => kindOfState(state) !== undefined);
    if (said.length === 0) return [];
    if (ONLY_FOUND_SO_RE.test(text) || /\bstill\b/i.test(text)) return said.filter((state) => state.endsWith(" skipped"));
    const news = opened || tellsNews(text);
    const isOfHisDevice = thingsOfHisDevice(text, somethingWorked);
    return said.filter(
      (state) =>
        news || state.endsWith(" skipped") || wanted.includes(thingOf(state)) || isOfHisDevice(thingOf(state)),
    );
  });
}

/** Tools that may show anything on the computer, each thing by its name. */
const SHOWS_WHAT_IT_NAMES_RE = /^(?:look_at_screen|ship_status|notifications|mcp:.*)$/;
const SAYS_ON_RE = /\b(?:on|enabled|yes|true|up|unblocked|playing|unmuted)\b/i;
const SAYS_OFF_RE = /\b(?:off|disabled|no|false|down|blocked|paused|stopped|muted)\b/i;
/** Lines that say how it is, where the words above would be misread or the others say more: a radio that is not blocked is on. */
const TOLD_BY: readonly (readonly [thing: string, on: RegExp, off: RegExp])[] = [
  ["bluetooth", /\bpowered:\s*yes\b/i, /\bpowered:\s*no\b/i],
  ["sound", /\bmute:\s*no\b/i, /\bmute:\s*yes\b|\[muted\]/i],
  ["dark mode", /\bdark\b/i, /\blight\b|\bdefault\b/i],
  ["", /\bsoft\s+blocked:\s*no\b/i, /\bblocked:\s*yes\b/i],
];
const LEVEL_RE = /(?<![\w.])(\d{1,3})\s?%/;
/** `wpctl get-volume`: "Volume: 0.40". */
const PART_OF_ONE_RE = /\bvolume:\s*([01])\.(\d\d)\b/i;
const LEVEL_VALUE_RE = / \d+$/;
const ON_OR_OFF_RE = / (?:on|off)$/;
/** Stands for a value that the answer gives in words nobody here can read. */
const SOME_VALUE = "?";

function levelShown(answer: string): string | undefined {
  const part = PART_OF_ONE_RE.exec(answer);
  return part ? String(Number(`${part[1]}${part[2]}`)) : LEVEL_RE.exec(answer)?.[1];
}

function valueShown(answer: string, thing = ""): string {
  for (const [of, isOn, isOff] of TOLD_BY) {
    if (of !== "" && of !== thing) continue;
    if (isOff.test(answer)) return "off";
    if (isOn.test(answer)) return "on";
  }
  const [on, off] = [SAYS_ON_RE.test(answer), SAYS_OFF_RE.test(answer)];
  return on === off ? SOME_VALUE : on ? "on" : "off";
}

/** What a look showed of the things in the table, as "sound 80", "wi-fi off" or "bluetooth ?". */
export function statesShownBy(
  tool: string,
  action: string,
  command: string | undefined,
  answer: string,
): string[] {
  const read = answer.slice(0, 4_000);
  if (tool === "sound") {
    if (action !== "get_volume") return [`music ${valueShown(read)}`];
    const level = LEVEL_RE.exec(read)?.[1];
    return [`sound ${level ?? SOME_VALUE}`, ...(/\bmuted\b/i.test(read) ? ["sound off"] : [])];
  }
  // Which of them the answer calls stopped, only its reader can tell.
  if (tool === "missions") return [`mission ${SOME_VALUE}`];
  if (command !== undefined) {
    const level = levelShown(read);
    const shown = thingsShownBy(command).map((thing) => {
      const value = level ?? valueShown(read, thing);
      // With the banners off, nothing disturbs him.
      const turned = thing === "do not disturb" && /\bshow-banners\b/.test(command);
      return `${thing} ${turned && value === "on" ? "off" : turned && value === "off" ? "on" : value}`;
    });
    return level !== undefined && /\[(?:muted|off)\]/i.test(read) ? [...shown, "sound off"] : shown;
  }
  if (!SHOWS_WHAT_IT_NAMES_RE.test(tool)) return [];
  const things = thingsNamedIn(read);
  return things.map((thing) => `${thing} ${things.length === 1 ? valueShown(read, thing) : SOME_VALUE}`);
}

/** The first state a sentence claims that no call brought about and none showed. */
export function unbackedStateIn(
  sentence: string,
  after: string,
  request: string,
  verified: readonly VerifiedToolReceipt[],
  /** The changes that failed: how it was before, it is still, and "already so" where there was nothing to change. */
  failed: readonly UnsettledFailure[],
): string | undefined {
  const wasSoBefore = tellsItWasSoBefore(normalizeTextForTruthChecks(sentence));
  const wanted = wantsChanged(request);
  const claimed = statesClaimedIn(sentence, after, wanted, verified.length > 0);
  if (claimed.length === 0) return undefined;
  const told = statesHeTells(request, wanted);
  return claimed.find(
    (state) =>
      !told.some((his) => backsState(his, state)) &&
      !failed.some(({ receipt, states }) =>
        states.some(
          (meant) =>
            (areOpposite(meant, state) && !LEVEL_VALUE_RE.test(meant) && !LEVEL_VALUE_RE.test(state)) ||
            (receipt.nothingThere === true && wasSoBefore && backsState(meant, state)),
        ),
      ) &&
      !verified.some(
        (receipt) =>
          receipt.meantStates?.some((meant) => backsState(meant, state)) === true ||
          receipt.looked?.states?.some((shown) => shows(shown, state)) === true ||
          doneByItsWords(state, receipt),
      ),
  );
}

function shows(shown: string, said: string): boolean {
  return shown.endsWith(` ${SOME_VALUE}`) ? sameThing(shown, said) : backsState(shown, said);
}

/** A click on "Wi-Fi", `{"entity": "bluetooth", "on": false}`: what it was for stands in the call. */
function doneByItsWords(state: string, { words }: VerifiedToolReceipt): boolean {
  if (words === undefined) return false;
  const value = state.slice(state.lastIndexOf(" ") + 1);
  if (value === "skipped") return words.does.includes("skip");
  return (
    (words.does.includes("toggle") || words.does.includes(value)) &&
    thingsNamedIn([...words.of, ...words.names].join(" ")).some((thing) => sameThing(`${thing} on`, state))
  );
}

/** "The volume is at 40%" right after a look that showed 80%, and "Wi-Fi is on" after one that showed it off. */
export function shownOtherwise(sentence: string, verified: readonly VerifiedToolReceipt[]): string | undefined {
  const known = verified.flatMap((receipt) => receipt.meantStates ?? receipt.looked?.states ?? []);
  if (known.length === 0) return undefined;
  return splitAssertionClauses(normalizeTextForTruthChecks(sentence)).flatMap(({ text, isQuestion }) =>
    isQuestion || isHypotheticalClause(text) || isHonestFailureOrNegation(text) ? [] : statesSaidToHold(text),
  ).find((said) => {
    const about = known.filter((state) => sameThing(state, said));
    // How loud it is says nothing of whether it is muted.
    const comparable = LEVEL_VALUE_RE.test(said) ? LEVEL_VALUE_RE : ON_OR_OFF_RE;
    return about.length > 0 && comparable.test(said) && about.every((state) => comparable.test(state) && !backsState(state, said));
  });
}
