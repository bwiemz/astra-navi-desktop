/**
 * What his words mean when he talks over her while her work is paused.
 *
 * A work phrase ("keep going", or a negated cancel like "don't stop everything" /
 * "wait, don't abort" / "never mind, don't stop") lets the held work continue; a
 * speech phrase ("stop reading") only silences her voice. The whole utterance must
 * be the phrase, apart from the politeness, retraction and name tokens stripped below.
 * Anything longer (or carrying an edit/redirect) is an edit to the request, not a
 * resume command.
 */

const WORK_PHRASES: readonly string[] = [
  "keep working",
  "keep going",
  "carry on",
  "go on",
  "continue",
  "go ahead",
];

const SPEECH_PHRASES: readonly string[] = ["stop reading", "stop talking"];

/**
 * Natural retraction / hesitation openers that may precede a work-continuation or
 * negated-cancel phrase ("never mind, don't stop", "wait, don't abort", "no, don't stop",
 * "never mind, keep going"). Never includes "yes" ("yes carry on" stays an edit).
 */
const WORK_RETRACTION_OPENERS: readonly string[] = [
  "never mind",
  "nevermind",
  "hold on",
  "all right",
  "actually",
  "alright",
  "sorry",
  "okay",
  "wait",
  "nope",
  "ok",
  "no",
  "uh",
  "um",
];

const NEGATED_PREFIXES: readonly string[] = ["don't ", "do not ", "dont "];
const NEGATED_CANCEL_VERBS: readonly string[] = ["stop", "cancel", "abort", "kill", "halt"];
/**
 * Closed set of generic current-work objects accepted after a negated cancel verb
 * ("don't stop everything", "don't stop the calculation", "don't abort it"). Specific
 * external targets ("don't stop the server", "don't cancel the flight") or speech verbs
 * ("don't stop talking") are excluded so genuine edits are never swallowed.
 */
const NEGATED_CANCEL_OBJECTS: readonly string[] = [
  "all of the calculations",
  "all of the tasks",
  "all of the jobs",
  "all of the work",
  "all of it",
  "all my tasks",
  "all my jobs",
  "all my work",
  "all the tasks",
  "all the jobs",
  "all the work",
  "all tasks",
  "all jobs",
  "all work",
  "the current calculation",
  "the running calculation",
  "the active calculation",
  "the current task",
  "the running task",
  "the active task",
  "the current job",
  "the running job",
  "the active job",
  "the current work",
  "the running work",
  "the active work",
  "this calculation",
  "that calculation",
  "the calculation",
  "this task",
  "that task",
  "the task",
  "this job",
  "that job",
  "the job",
  "this work",
  "that work",
  "the work",
  "everything",
  "working",
  "that",
  "this",
  "all",
  "it",
];

const TRAILING_PUNCTUATION = new Set([".", "!", "?", "…", " "]);

/** Drop the trailing run of sentence punctuation and spaces (a loop, not a `+$` regex, so it stays linear). */
function trimEnd(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

function normalise(words: string): string {
  return words
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[,;.!\u2014\u2013]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Her whole name, for "Astra Navi, keep going" while her work is held: the voice side and the
 * brain both read it here, and the phrases count it whole or by its first word. An untrusted
 * import's name is not used.
 */
export function herFullName(character: { displayName?: string; untrusted?: boolean }): string {
  return (character.untrusted ? "" : (character.displayName ?? "").trim()) || "Astra Navi";
}

/** The name she answers to elsewhere: "Astra Navi" answers to "Astra". */
export function herShortName(character: { displayName?: string; untrusted?: boolean }): string {
  const name = herFullName(character);
  return name === "Astra Navi" ? "Astra" : name;
}

/** Her name as he may say it: whole, or by its first word ("Kira" for "Kira Moon"), whole first. */
export function nameForms(herName: string | undefined): readonly string[] {
  const name = herName ? normalise(herName) : "";
  if (!name) return [];
  const first = name.split(" ")[0] ?? name;
  return first === name ? [name] : [name, first];
}

function stripTrailing(text: string, name: readonly string[]): string {
  // Each kind (please, thanks / thank you, her name) is stripped at most once.
  const remaining: (readonly string[])[] = [["please"], ["thanks", "thank you"]];
  if (name.length > 0) remaining.push(name);
  let current = trimEnd(text);
  for (;;) {
    let stripped = false;
    for (const [index, kind] of remaining.entries()) {
      const token = kind.find((t) => current.endsWith(` ${t}`));
      if (token === undefined) continue;
      current = trimEnd(current.slice(0, current.length - token.length - 1));
      remaining.splice(index, 1);
      stripped = true;
      break;
    }
    if (!stripped) return current;
  }
}

function stripLeading(
  text: string,
  name: readonly string[],
  allowRetractionOpeners = false,
): string {
  // Each kind (her name, please, just) is stripped at most once. When retraction openers are
  // allowed, up to two distinct hesitation/retraction tokens ("no, wait, don't stop") may precede
  // the core phrase, never repeating the same token.
  const remaining: (readonly string[])[] = [["please"], ["just"]];
  if (name.length > 0) remaining.push(name);
  const usedOpeners = new Set<string>();
  let current = text;
  for (;;) {
    let stripped = false;
    for (const [index, kind] of remaining.entries()) {
      const token = kind.find((t) => current.startsWith(`${t} `));
      if (token === undefined) continue;
      current = current.slice(token.length + 1);
      remaining.splice(index, 1);
      stripped = true;
      break;
    }
    if (stripped) continue;
    if (allowRetractionOpeners && usedOpeners.size < 2) {
      const opener = WORK_RETRACTION_OPENERS.find(
        (t) => !usedOpeners.has(t) && current.startsWith(`${t} `),
      );
      if (opener !== undefined) {
        current = current.slice(opener.length + 1);
        usedOpeners.add(opener);
        continue;
      }
    }
    return current;
  }
}

/**
 * Matches a negated cancel/stop/abort prefix at the start of normalized text (e.g.
 * `"don't stop everything"`, `"do not cancel"`, `"don't abort it"`, `"don't stop the calculation"`)
 * and returns the remaining text after it (empty string when the whole phrase was consumed), or
 * `null` if the text does not start with one. Strictly linear.
 */
function consumeNegatedCancelPrefix(text: string): string | null {
  const neg = NEGATED_PREFIXES.find((p) => text.startsWith(p));
  if (neg === undefined) return null;
  const afterNeg = text.slice(neg.length);
  const verb = NEGATED_CANCEL_VERBS.find(
    (v) => afterNeg === v || afterNeg.startsWith(`${v} `),
  );
  if (verb === undefined) return null;
  const afterVerb = afterNeg.length === verb.length ? "" : afterNeg.slice(verb.length + 1);
  if (afterVerb === "") return "";
  const obj = NEGATED_CANCEL_OBJECTS.find(
    (o) => afterVerb === o || afterVerb.startsWith(`${o} `),
  );
  if (obj === undefined) return afterVerb;
  return afterVerb.length === obj.length ? "" : afterVerb.slice(obj.length + 1);
}

/**
 * True when his whole utterance (apart from her name, politeness, and retraction openers) is a
 * pure negated-cancel / keep-going directive ("don't stop everything", "do not stop", "don't
 * cancel", "wait, don't abort", "never mind, don't stop everything", "don't stop, keep going").
 * Returns `false` for edits ("don't stop, make it 50 times 17"), specific targets ("don't stop
 * the server"), speech negations ("don't stop talking"), and compound silence directives
 * ("don't stop everything, just be quiet").
 */
export function isNegatedCancelPhrase(words: string, herName?: string): boolean {
  const name = nameForms(herName);
  const text = stripLeading(stripTrailing(normalise(words), name), name, true);
  const rest = consumeNegatedCancelPrefix(text);
  if (rest === null) return false;
  if (rest === "") return true;
  let tail = rest;
  if (tail.startsWith("and ")) tail = tail.slice(4);
  else if (tail.startsWith("but ")) tail = tail.slice(4);
  tail = stripLeading(tail, [], false);
  return WORK_PHRASES.includes(tail);
}

function matches(
  words: string,
  phrases: readonly string[],
  herName?: string,
  allowRetractionOpeners = false,
): boolean {
  const name = nameForms(herName);
  const text = stripLeading(stripTrailing(normalise(words), name), name, allowRetractionOpeners);
  return phrases.includes(text);
}

export function isWorkPhrase(words: string, herName?: string): boolean {
  return matches(words, WORK_PHRASES, herName, true) || isNegatedCancelPhrase(words, herName);
}

export function isSpeechPhrase(words: string, herName?: string): boolean {
  return matches(words, SPEECH_PHRASES, herName, false);
}

/**
 * Whether his words open with this phrase, once her name, politeness/retraction openers, "please"
 * and "just" are stripped from the front as above: "Stop talking and keep going" opens with "stop
 * talking"; "Kira, stop reading" does not when Kira is not her name (an untrusted import's never is).
 */
export function opensWithPhrase(words: string, phrase: string, herName?: string): boolean {
  const head = trimEnd(normalise(phrase));
  if (!head) return false;
  const text = stripLeading(trimEnd(normalise(words)), nameForms(herName), true);
  return text.startsWith(head) && !/[\p{L}\p{N}]/u.test(text.charAt(head.length));
}
