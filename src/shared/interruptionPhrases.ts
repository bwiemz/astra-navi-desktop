/**
 * What his words mean when he talks over her while her work is paused.
 *
 * A work phrase ("keep going") lets the work continue; a speech phrase
 * ("stop reading") only silences her voice. The whole utterance must be the
 * phrase, apart from the politeness and name tokens stripped below. Anything
 * longer is an edit to the request, not a command.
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

const TRAILING_PUNCTUATION = new Set([".", "!", "?", "…", " "]);

/** Drop the trailing run of sentence punctuation and spaces (a loop, not a `+$` regex, so it stays linear). */
function trimEnd(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

function normalise(words: string): string {
  return words.toLowerCase().replace(/,/g, "").replace(/\s+/g, " ").trim();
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

function stripLeading(text: string, name: readonly string[]): string {
  // Each kind (her name, please, just) is stripped at most once.
  const remaining: (readonly string[])[] = [["please"], ["just"]];
  if (name.length > 0) remaining.push(name);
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
    if (!stripped) return current;
  }
}

function matches(words: string, phrases: readonly string[], herName?: string): boolean {
  const name = nameForms(herName);
  const text = stripLeading(stripTrailing(normalise(words), name), name);
  return phrases.includes(text);
}

export function isWorkPhrase(words: string, herName?: string): boolean {
  return matches(words, WORK_PHRASES, herName);
}

export function isSpeechPhrase(words: string, herName?: string): boolean {
  return matches(words, SPEECH_PHRASES, herName);
}

/**
 * Whether his words open with this phrase, once her name, "please" and "just" are stripped from
 * the front as above: "Stop talking and keep going" opens with "stop talking"; "Kira, stop
 * reading" does not when Kira is not her name (an untrusted import's never is).
 */
export function opensWithPhrase(words: string, phrase: string, herName?: string): boolean {
  const head = trimEnd(normalise(phrase));
  if (!head) return false;
  const text = stripLeading(trimEnd(normalise(words)), nameForms(herName));
  return text.startsWith(head) && !/[\p{L}\p{N}]/u.test(text.charAt(head.length));
}
