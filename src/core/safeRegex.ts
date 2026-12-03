export const MAX_SAFE_REGEX_LENGTH = 240;
export const MAX_SAFE_REGEX_GROUP_DEPTH = 4;
export const MAX_SAFE_REGEX_QUANTIFIERS = 12;
export const MAX_SAFE_REGEX_UNBOUNDED_PER_BRANCH = 3;

interface RegexQuantifier {
  min: number;
  max: number;
}

type RegexAtom =
  | {
      kind: "literal";
      charValue: string;
      min: number;
      max: number;
    }
  | {
      kind: "shorthand";
      code: string;
      min: number;
      max: number;
    }
  | {
      kind: "charclass" | "wildcard" | "anchor";
      min: number;
      max: number;
    }
  | {
      kind: "group";
      branches: RegexAtom[][];
      min: number;
      max: number;
    };

function parseHexEscape(pattern: string, start: number, digits: number): { ch: string; next: number } | null {
  const slice = pattern.slice(start, start + digits);
  if (slice.length !== digits || !/^[0-9a-fA-F]+$/.test(slice)) return null;
  const code = Number.parseInt(slice, 16);
  return { ch: String.fromCodePoint(code), next: start + digits };
}

function readEscape(
  pattern: string,
  pos: number,
  label: string,
): { kind: "literal"; charValue: string; next: number } | { kind: "shorthand"; code: string; next: number } | { kind: "anchor"; next: number } {
  const ch = pattern[pos];
  if (ch === undefined) {
    throw new Error(`Invalid regular expression in ${label}: trailing backslash.`);
  }
  if ((ch >= "1" && ch <= "9") || ch === "k") {
    throw new Error(`Unsafe regular expression in ${label}: backreferences are not allowed.`);
  }
  if (ch === "b" || ch === "B") {
    return { kind: "anchor", next: pos + 1 };
  }
  if (ch === "d" || ch === "D" || ch === "w" || ch === "W" || ch === "s" || ch === "S") {
    return { kind: "shorthand", code: ch, next: pos + 1 };
  }
  if (ch === "p" || ch === "P") {
    if (pattern[pos + 1] === "{") {
      const closeIdx = pattern.indexOf("}", pos + 2);
      if (closeIdx !== -1) {
        return { kind: "shorthand", code: ch, next: closeIdx + 1 };
      }
    }
    return { kind: "shorthand", code: ch, next: pos + 1 };
  }
  switch (ch) {
    case "n":
      return { kind: "literal", charValue: "\n", next: pos + 1 };
    case "r":
      return { kind: "literal", charValue: "\r", next: pos + 1 };
    case "t":
      return { kind: "literal", charValue: "\t", next: pos + 1 };
    case "f":
      return { kind: "literal", charValue: "\f", next: pos + 1 };
    case "v":
      return { kind: "literal", charValue: "\v", next: pos + 1 };
    case "0":
      return { kind: "literal", charValue: "\0", next: pos + 1 };
    case "x": {
      const hex = parseHexEscape(pattern, pos + 1, 2);
      if (hex) return { kind: "literal", charValue: hex.ch, next: hex.next };
      return { kind: "literal", charValue: "x", next: pos + 1 };
    }
    case "u": {
      if (pattern[pos + 1] === "{") {
        const closeIdx = pattern.indexOf("}", pos + 2);
        if (closeIdx !== -1) {
          const hexStr = pattern.slice(pos + 2, closeIdx);
          if (/^[0-9a-fA-F]+$/.test(hexStr)) {
            const code = Number.parseInt(hexStr, 16);
            if (code <= 0x10ffff) {
              return { kind: "literal", charValue: String.fromCodePoint(code), next: closeIdx + 1 };
            }
          }
        }
      }
      const hex = parseHexEscape(pattern, pos + 1, 4);
      if (hex) return { kind: "literal", charValue: hex.ch, next: hex.next };
      return { kind: "literal", charValue: "u", next: pos + 1 };
    }
    case "c":
      if (pos + 1 < pattern.length) {
        return { kind: "literal", charValue: pattern[pos + 1] ?? "c", next: pos + 2 };
      }
      return { kind: "literal", charValue: "c", next: pos + 1 };
    default:
      return { kind: "literal", charValue: ch, next: pos + 1 };
  }
}

function readCharClassEnd(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === "^") i += 1;
  if (pattern[i] === "]") i += 1;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "]") {
      return i + 1;
    }
    i += 1;
  }
  return pattern.length;
}

function readQuantifier(
  pattern: string,
  pos: number,
): { q: RegexQuantifier; next: number } | null {
  const ch = pattern[pos];
  let q: RegexQuantifier | null = null;
  let next = pos;
  if (ch === "*") {
    q = { min: 0, max: Infinity };
    next = pos + 1;
  } else if (ch === "+") {
    q = { min: 1, max: Infinity };
    next = pos + 1;
  } else if (ch === "?") {
    q = { min: 0, max: 1 };
    next = pos + 1;
  } else if (ch === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (m) {
      const min = Number.parseInt(m[1] ?? "0", 10);
      const max =
        m[2] === undefined ? min : m[2] === "" ? Infinity : Number.parseInt(m[2], 10);
      q = { min, max };
      next = pos + m[0].length;
    }
  }
  if (!q) return null;
  if (pattern[next] === "?") {
    next += 1;
  }
  return { q, next };
}

function parseGroupBranches(
  pattern: string,
  startPos: number,
  depth: number,
  state: { quantifierCount: number },
  label: string,
): { branches: RegexAtom[][]; next: number } {
  if (depth > MAX_SAFE_REGEX_GROUP_DEPTH) {
    throw new Error(
      `Unsafe regular expression in ${label}: group nesting exceeds maximum depth of ${MAX_SAFE_REGEX_GROUP_DEPTH}.`,
    );
  }
  const branches: RegexAtom[][] = [[]];
  let current = branches[0] as RegexAtom[];
  let pos = startPos;

  while (pos < pattern.length) {
    const ch = pattern[pos];
    if (ch === ")") {
      return { branches, next: pos + 1 };
    }
    if (ch === "|") {
      current = [];
      branches.push(current);
      pos += 1;
      continue;
    }

    let atom: RegexAtom;
    if (ch === "(") {
      let bodyStart = pos + 1;
      if (pattern[bodyStart] === "?") {
        const afterQ = pattern.slice(bodyStart + 1);
        if (
          afterQ.startsWith("=") ||
          afterQ.startsWith("!") ||
          afterQ.startsWith("<=") ||
          afterQ.startsWith("<!")
        ) {
          throw new Error(
            `Unsafe regular expression in ${label}: lookaround assertions are not allowed.`,
          );
        }
        if (afterQ.startsWith(":")) {
          bodyStart += 2;
        } else if (afterQ.startsWith("<")) {
          const endName = pattern.indexOf(">", bodyStart + 2);
          if (endName !== -1) bodyStart = endName + 1;
        } else {
          const colonIdx = pattern.indexOf(":", bodyStart + 1);
          if (colonIdx !== -1 && colonIdx - bodyStart <= 8) {
            bodyStart = colonIdx + 1;
          }
        }
      }
      const sub = parseGroupBranches(pattern, bodyStart, depth + 1, state, label);
      pos = sub.next;
      atom = { kind: "group", branches: sub.branches, min: 1, max: 1 };
    } else if (ch === "[") {
      pos = readCharClassEnd(pattern, pos);
      atom = { kind: "charclass", min: 1, max: 1 };
    } else if (ch === "\\") {
      const esc = readEscape(pattern, pos + 1, label);
      pos = esc.next;
      if (esc.kind === "literal") {
        atom = { kind: "literal", charValue: esc.charValue, min: 1, max: 1 };
      } else if (esc.kind === "shorthand") {
        atom = { kind: "shorthand", code: esc.code, min: 1, max: 1 };
      } else {
        atom = { kind: "anchor", min: 1, max: 1 };
      }
    } else if (ch === ".") {
      pos += 1;
      atom = { kind: "wildcard", min: 1, max: 1 };
    } else if (ch === "^" || ch === "$") {
      pos += 1;
      atom = { kind: "anchor", min: 1, max: 1 };
    } else {
      pos += 1;
      atom = { kind: "literal", charValue: ch ?? "", min: 1, max: 1 };
    }

    const qRes = readQuantifier(pattern, pos);
    if (qRes) {
      state.quantifierCount += 1;
      if (state.quantifierCount > MAX_SAFE_REGEX_QUANTIFIERS) {
        throw new Error(
          `Unsafe regular expression in ${label}: exceeds maximum of ${MAX_SAFE_REGEX_QUANTIFIERS} quantifiers.`,
        );
      }
      atom.min = qRes.q.min;
      atom.max = qRes.q.max;
      pos = qRes.next;
    }

    current.push(atom);
  }

  return { branches, next: pos };
}

function groupHasInnerQuantifier(branches: readonly RegexAtom[][]): boolean {
  for (const branch of branches) {
    for (const atom of branch) {
      if (atom.min !== atom.max || atom.max > 1) {
        return true;
      }
      if (atom.kind === "group" && groupHasInnerQuantifier(atom.branches)) {
        return true;
      }
    }
  }
  return false;
}

function extractSimpleLiteralBranchPrefix(branch: readonly RegexAtom[]): string | null {
  if (branch.length === 0) return null;
  let firstChar: string | null = null;
  for (const atom of branch) {
    if (atom.min !== 1 || atom.max !== 1) return null;
    if (atom.kind === "literal") {
      if (firstChar === null) firstChar = atom.charValue;
      continue;
    }
    if (atom.kind === "group" && atom.branches.length === 1 && atom.branches[0]) {
      const subPrefix = extractSimpleLiteralBranchPrefix(atom.branches[0]);
      if (subPrefix === null) return null;
      if (firstChar === null) firstChar = subPrefix;
      continue;
    }
    return null;
  }
  return firstChar;
}

function canShorthandMatchChar(code: string, ch: string): boolean {
  switch (code) {
    case "d":
      return ch >= "0" && ch <= "9";
    case "D":
      return !(ch >= "0" && ch <= "9");
    case "w":
      return /[A-Za-z0-9_]/.test(ch);
    case "W":
      return !/[A-Za-z0-9_]/.test(ch);
    case "s":
      return /\s/.test(ch);
    case "S":
      return !/\s/.test(ch);
    default:
      return true;
  }
}

function canAtomsOverlap(a: RegexAtom, b: RegexAtom): boolean {
  if (a.kind === "literal" && b.kind === "literal") {
    return a.charValue === b.charValue;
  }
  if (a.kind === "shorthand" && b.kind === "literal") {
    return canShorthandMatchChar(a.code, b.charValue);
  }
  if (a.kind === "literal" && b.kind === "shorthand") {
    return canShorthandMatchChar(b.code, a.charValue);
  }
  if (a.kind === "shorthand" && b.kind === "shorthand") {
    if (a.code === b.code) return true;
    if ((a.code === "d" && b.code === "s") || (a.code === "s" && b.code === "d")) return false;
    if ((a.code === "w" && b.code === "s") || (a.code === "s" && b.code === "w")) return false;
    if ((a.code === "d" && b.code === "D") || (a.code === "D" && b.code === "d")) return false;
    if ((a.code === "w" && b.code === "W") || (a.code === "W" && b.code === "w")) return false;
    if ((a.code === "s" && b.code === "S") || (a.code === "S" && b.code === "s")) return false;
    return true;
  }
  return true;
}

function validateBranches(branches: readonly RegexAtom[][], label: string): void {
  for (const branch of branches) {
    let unboundedCount = 0;
    let prevUnbounded: RegexAtom | null = null;

    for (const atom of branch) {
      if (atom.kind === "group") {
        if (atom.max > 1 && groupHasInnerQuantifier(atom.branches)) {
          throw new Error(
            `Unsafe regular expression in ${label}: nested quantifiers are not allowed.`,
          );
        }
        if (atom.max > 1 && atom.branches.length > 1) {
          const seenPrefixes = new Set<string>();
          for (const alt of atom.branches) {
            const prefix = extractSimpleLiteralBranchPrefix(alt);
            if (prefix === null || seenPrefixes.has(prefix)) {
              throw new Error(
                `Unsafe regular expression in ${label}: ambiguous alternation inside repeating group is not allowed.`,
              );
            }
            seenPrefixes.add(prefix);
          }
        }
        validateBranches(atom.branches, label);
      }

      if (atom.max === Infinity) {
        unboundedCount += 1;
        if (unboundedCount > MAX_SAFE_REGEX_UNBOUNDED_PER_BRANCH) {
          throw new Error(
            `Unsafe regular expression in ${label}: too many unbounded quantifiers in sequence.`,
          );
        }
        if (prevUnbounded && canAtomsOverlap(prevUnbounded, atom)) {
          throw new Error(
            `Unsafe regular expression in ${label}: overlapping unbounded quantifiers are not allowed.`,
          );
        }
        prevUnbounded = atom;
      } else if (atom.min >= 1 && atom.kind !== "anchor") {
        prevUnbounded = null;
      }
    }
  }
}

export function compileSafeRegex(pattern: string, label = "pattern"): RegExp {
  if (typeof pattern !== "string") {
    throw new Error(`Invalid regular expression in ${label}: pattern must be a string.`);
  }
  if (pattern.length > MAX_SAFE_REGEX_LENGTH) {
    throw new Error(
      `Unsafe regular expression in ${label}: exceeds maximum length of ${MAX_SAFE_REGEX_LENGTH} characters.`,
    );
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(pattern);
  } catch (err) {
    throw new Error(
      `Invalid regular expression in ${label}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  const parsed = parseGroupBranches(pattern, 0, 0, { quantifierCount: 0 }, label);
  validateBranches(parsed.branches, label);
  return compiled;
}
