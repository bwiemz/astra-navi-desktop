/** So few letters may well be said twice: "Okay.", "You rolled a 4." */
const LEAST_LETTERS = 20;
/** Code, lists and tables have the same line in them more than once. */
const HAS_FORM_RE = /```|~~~|^[ \t]*(?:[-*+|>#]|\d+[.)])/m;

const lettersOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * What is new in the words she put between two calls. She often tells the same after each of them:
 * "Done, Captain. ~/echo.txt is now saved with your text." stood there five times in one reply.
 * `said` holds what she said before the calls so far, and gets what is new.
 */
export function withoutSaidAgain(stretch: string, said: Set<string>): string {
  if (HAS_FORM_RE.test(stretch)) return stretch;
  // Every second one is the blank between two sentences.
  const parts = stretch.split(/((?<=[.!?。！？])\s+|\n+)/);
  const letters = parts.map((part, at) => (at % 2 === 0 ? lettersOf(part) : ""));
  const isOld = letters.map((one) => one !== "" && said.has(one));
  for (const one of letters) if (one !== "") said.add(one);
  if (!isOld.includes(true)) return stretch;
  const isAllOld = letters.every((one, at) => one === "" || isOld[at]);
  if (isAllOld) return letters.join("").length >= LEAST_LETTERS ? "" : stretch;
  return parts.filter((_, at) => {
    const sentence = at % 2 === 0 ? at : at - 1;
    return !(isOld[sentence] && (letters[sentence]?.length ?? 0) >= LEAST_LETTERS);
  }).join("");
}
