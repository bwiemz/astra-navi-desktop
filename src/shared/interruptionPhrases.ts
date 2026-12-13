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

function stripTrailing(text: string, name: string): string {
  // Each kind (please, thanks / thank you, her name) is stripped at most once.
  const remaining: (readonly string[])[] = [["please"], ["thanks", "thank you"]];
  if (name) remaining.push([name]);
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

function stripLeading(text: string, name: string): string {
  // Each kind (her name, please, just) is stripped at most once.
  const remaining: string[] = ["please", "just"];
  if (name) remaining.push(name);
  let current = text;
  for (;;) {
    const token = remaining.find((t) => current.startsWith(`${t} `));
    if (token === undefined) return current;
    current = current.slice(token.length + 1);
    remaining.splice(remaining.indexOf(token), 1);
  }
}

function matches(words: string, phrases: readonly string[], herName?: string): boolean {
  const name = herName ? normalise(herName) : "";
  const text = stripLeading(stripTrailing(normalise(words), name), name);
  return phrases.includes(text);
}

export function isWorkPhrase(words: string, herName?: string): boolean {
  return matches(words, WORK_PHRASES, herName);
}

export function isSpeechPhrase(words: string, herName?: string): boolean {
  return matches(words, SPEECH_PHRASES, herName);
}
