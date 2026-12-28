/**
 * Patterns such as `*.txt`, `t?x[aeo]s` and `clients/**`, compared with names in one pass over
 * the name. The patterns are written by whoever wrote the command, so none may take long: each
 * character of a name is looked at once for the places in the pattern that are still open, and
 * what would be too much even so is said to be undecided.
 */

/** One step of a pattern: a character that must be there, or any number that may be. */
export type Step =
  | { kind: "one"; fits: (char: string) => boolean }
  /** `skips`: as many steps after it may be left out along with it (`**` and its slash). */
  | { kind: "many"; slashes: boolean; skips: number };

export interface Steps {
  steps: readonly Step[];
  /** The fewest characters that fit. */
  least: number;
  /** False when part of it is taken for any character at all, as its meaning is not known. */
  exact: boolean;
}

/** How far a text got: the steps that may come `next`, and whether they had `ended` on the way. */
interface Followed {
  /** Not 0 for each step that may come next; the last one stands for the end of the pattern. */
  next: Uint8Array;
  ended: boolean;
}

/** Steps times characters one comparison may take: a few thousandths of a second. */
const MOST_WORK = 4_000_000;

const CLASSES: Readonly<Record<string, RegExp>> = {
  alpha: /\p{L}/u,
  digit: /\d/,
  alnum: /[\p{L}\d]/u,
  upper: /\p{Lu}/u,
  lower: /\p{Ll}/u,
  space: /\s/,
  blank: /[ \t]/,
  punct: /[!-/:-@[-`{-~]/,
  xdigit: /[\da-f]/i,
  cntrl: /[\0-\x1f\x7f]/, // eslint-disable-line no-control-regex -- what the class is
  graph: /[^\s\0-\x1f\x7f]/, // eslint-disable-line no-control-regex -- what the class is
  print: /[^\0-\x1f\x7f]/, // eslint-disable-line no-control-regex -- what the class is
  word: /[\p{L}\d_]/u,
};

export function anyOf(slashes: boolean, skips = 0): Step {
  return { kind: "many", slashes, skips };
}

export function plain(wanted: string): Step {
  return { kind: "one", fits: (char) => char === wanted };
}

export function made(steps: readonly Step[], exact = true): Steps {
  const kept: Step[] = [];
  for (const step of steps) {
    const last = kept.at(-1);
    // Two in a row are no more than one: together they would only take longer.
    if (step.kind === "many" && step.skips === 0 && last?.kind === "many" && last.skips === 0) {
      if (step.slashes) kept[kept.length - 1] = step;
    } else kept.push(step);
  }
  const optional = kept.reduce((sum, step) => sum + (step.kind === "many" ? step.skips : 0), 0);
  const ones = kept.filter(({ kind }) => kind === "one").length;
  return { steps: kept, least: Math.max(0, ones - optional), exact };
}

export interface CharacterSet {
  /** Where the pattern goes on behind the set. */
  end: number;
  fits: (char: string) => boolean;
  /** False for one whose meaning is not known: it fits any character. */
  exact: boolean;
}

/** The set (`[a-z]`, `[!x]`, `[[:alpha:]]`) that opens at `at`; null when it is never closed. */
export function setAt(pattern: string, at: number, ignoresCase = false): CharacterSet | null {
  let i = at + 1;
  const negated = pattern[i] === "!" || pattern[i] === "^";
  if (negated) i += 1;
  const tests: ((char: string) => boolean)[] = [];
  let exact = true;
  for (let first = true; ; first = false) {
    const char = pattern[i];
    if (char === undefined) return null;
    if (char === "]" && !first) break;
    if (char === "[" && /[:.=]/.test(pattern[i + 1] ?? "")) {
      const kind = pattern[i + 1] ?? "";
      const close = pattern.indexOf(`${kind}]`, i + 2);
      if (close !== -1) {
        const named = kind === ":" ? CLASSES[pattern.slice(i + 2, close)] : undefined;
        if (named) tests.push((one) => named.test(one));
        else exact = false;
        i = close + 2;
        continue;
      }
    }
    const literal = (): string => {
      if (pattern[i] === "\\" && i + 1 < pattern.length) i += 1;
      const one = pattern[i] ?? "";
      i += 1;
      return one;
    };
    const from = literal();
    if (pattern[i] === "-" && pattern[i + 1] !== "]" && i + 1 < pattern.length) {
      i += 1;
      const to = literal();
      tests.push((one) => one >= from && one <= to);
    } else tests.push((one) => one === from);
  }
  const inSet = (char: string): boolean => tests.some((test) => test(char));
  const either = ignoresCase
    ? (char: string) => inSet(char.toLowerCase()) || inSet(char.toUpperCase())
    : inSet;
  return { end: i + 1, exact, fits: exact ? (char) => either(char) !== negated : () => true };
}

/** Follows `text` from its start; null when that would take too long. */
export function follow({ steps }: Steps, text: string): Followed | null {
  const count = steps.length;
  if (count * text.length > MOST_WORK) return null;
  let next = new Uint8Array(count + 1);
  let after = new Uint8Array(count + 1);
  /** `many` may stand for nothing at all, and only then for what it skips as well. */
  const open = (into: Uint8Array, index: number, taken: boolean): number => {
    if (taken && into[index] === 0) into[index] = 1;
    let last = index;
    for (let at = taken ? index + 1 : index; into[at] !== 2; at += 1) {
      into[at] = 2;
      last = Math.max(last, at);
      const step = steps[at];
      if (step?.kind !== "many") break;
      if (step.skips > 0) last = Math.max(last, open(into, at + 1 + step.skips, false));
    }
    return last;
  };
  /** The open steps are all between these two. */
  let low = 0;
  let high = open(next, 0, false);
  let ended = next[count] !== 0;
  for (const char of text) {
    after.fill(0, 0, count + 1);
    let lowest = count + 1;
    let highest = -1;
    for (let index = low; index <= high; index += 1) {
      if (next[index] === 0) continue;
      const step = steps[index];
      if (step === undefined) continue;
      const isMany = step.kind === "many";
      if (isMany ? !step.slashes && char === "/" : !step.fits(char)) continue;
      const to = isMany ? index : index + 1;
      lowest = Math.min(lowest, to);
      highest = Math.max(highest, open(after, to, isMany));
    }
    [next, after] = [after, next];
    low = lowest;
    high = highest;
    if (highest === -1) break;
    ended ||= next[count] !== 0;
  }
  return { next, ended };
}

/** Whether the whole of `text` fits; null when that was not worked out. */
export function fits(pattern: Steps, text: string): boolean | null {
  if (pattern.least > text.length) return false;
  const followed = follow(pattern, text);
  if (followed === null) return null;
  const all = followed.next[pattern.steps.length] !== 0;
  return all && !pattern.exact ? null : all;
}
