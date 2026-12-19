export const MAX_SAFE_REGEX_LENGTH = 240;
export const MAX_SAFE_REGEX_GROUP_DEPTH = 4;
export const MAX_SAFE_REGEX_QUANTIFIERS = 12;
export const MAX_SAFE_REGEX_UNBOUNDED_PER_BRANCH = 3;
export const MAX_SAFE_REGEX_FIXED_REPEAT = 256;
export const MAX_SAFE_REGEX_VARIABLE_REPEAT = 64;
export const MAX_SAFE_REGEX_AMBIGUOUS_ALTERNATIONS = 6;
export const MAX_SAFE_REGEX_BRANCH_FACTOR = 64;
export const MAX_SAFE_REGEX_VARIABLE_REPEAT_BRANCH_FACTOR = 8;
export const MAX_SAFE_REGEX_UNANCHORED_UNBOUNDED_BRANCH_FACTOR = 1;
export const MAX_SAFE_REGEX_LARGE_FIXED_REPEAT = 16;
/**
 * Longest text any accepted pattern is run on. Every accepted pattern matches in time that
 * grows in proportion to the text, but with a constant of up to a few hundred steps per
 * character (`(?:a|b){256}=`), which is about 40 ms at this length.
 */
export const MAX_SAFE_REGEX_INPUT_LENGTH = 65_536;
/**
 * Longest text run through a pattern whose time can grow with the square of the text: one
 * with an unbounded quantifier that can start a match anywhere (`\s+$`, `\d+x`, `.*x`). On
 * 8,192 characters these take about 20-30 ms; on 256K they would take tens of seconds.
 */
export const MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH = 8_192;

type CharInterval = readonly [number, number];

interface RegexQuantifier {
  min: number;
  max: number;
}

interface ParserFlags {
  caseInsensitive: boolean;
  dotAll: boolean;
  multiline: boolean;
}

type RegexAtom =
  | {
      kind: "charset";
      intervals: CharInterval[];
      min: number;
      max: number;
    }
  | {
      kind: "anchor";
      char: "^" | "^m" | "$" | "\\b" | "\\B";
      min: number;
      max: number;
    }
  | {
      kind: "group";
      branches: RegexAtom[][];
      min: number;
      max: number;
    };

function normalizeIntervals(raw: readonly CharInterval[]): CharInterval[] {
  const valid: Array<[number, number]> = [];
  for (const [loRaw, hiRaw] of raw) {
    const lo = Math.max(0, loRaw);
    const hi = Math.min(0xffff, hiRaw);
    if (lo <= hi) {
      valid.push([lo, hi]);
    }
  }
  if (valid.length === 0) return [];
  valid.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const first = valid[0];
  if (!first) return [];
  const merged: Array<[number, number]> = [[first[0], first[1]]];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = merged[merged.length - 1];
    const next = valid[i];
    if (!cur || !next) continue;
    if (next[0] <= cur[1] + 1) {
      if (next[1] > cur[1]) cur[1] = next[1];
    } else {
      merged.push([next[0], next[1]]);
    }
  }
  return merged;
}

function unionIntervals(a: readonly CharInterval[], b: readonly CharInterval[]): CharInterval[] {
  if (a.length === 0) return normalizeIntervals(b);
  if (b.length === 0) return normalizeIntervals(a);
  return normalizeIntervals([...a, ...b]);
}

function invertIntervals(intervals: readonly CharInterval[]): CharInterval[] {
  const norm = normalizeIntervals(intervals);
  const out: CharInterval[] = [];
  let cursor = 0;
  for (const [lo, hi] of norm) {
    if (cursor < lo) {
      out.push([cursor, lo - 1]);
    }
    cursor = hi + 1;
  }
  if (cursor <= 0xffff) {
    out.push([cursor, 0xffff]);
  }
  return out;
}

function intervalsOverlap(a: readonly CharInterval[], b: readonly CharInterval[]): boolean {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ai = a[i];
    const bj = b[j];
    if (!ai || !bj) break;
    const [alo, ahi] = ai;
    const [blo, bhi] = bj;
    if (ahi < blo) {
      i += 1;
    } else if (bhi < alo) {
      j += 1;
    } else {
      return true;
    }
  }
  return false;
}

function intervalsEqual(a: readonly CharInterval[], b: readonly CharInterval[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ai = a[i];
    const bi = b[i];
    if (!ai || !bi || ai[0] !== bi[0] || ai[1] !== bi[1]) return false;
  }
  return true;
}

interface CaseFoldEntry {
  code: number;
  intervals: CharInterval[];
}

interface CaseFoldTable {
  byCode: Map<number, CharInterval[]>;
  entries: CaseFoldEntry[];
}

let cachedCaseFoldTable: CaseFoldTable | null = null;

function canonicalizeNonUnicode(code: number): number {
  const upper = String.fromCharCode(code).toUpperCase();
  if (upper.length !== 1) return code;
  const cu = upper.charCodeAt(0);
  if (code >= 128 && cu < 128) return code;
  return cu;
}

function getCaseFoldTable(): CaseFoldTable {
  if (cachedCaseFoldTable) return cachedCaseFoldTable;
  const groups = new Map<number, number[]>();
  for (let code = 0; code <= 0xffff; code += 1) {
    const canon = canonicalizeNonUnicode(code);
    let bucket = groups.get(canon);
    if (!bucket) {
      bucket = [code];
      groups.set(canon, bucket);
    } else {
      bucket.push(code);
    }
  }
  const byCode = new Map<number, CharInterval[]>();
  for (const bucket of groups.values()) {
    if (bucket.length <= 1) continue;
    const intervals = normalizeIntervals(bucket.map((c): CharInterval => [c, c]));
    for (const c of bucket) {
      byCode.set(c, intervals);
    }
  }
  const entries: CaseFoldEntry[] = [];
  const sortedCodes = Array.from(byCode.keys()).sort((a, b) => a - b);
  for (const code of sortedCodes) {
    const intervals = byCode.get(code);
    if (intervals) {
      entries.push({ code, intervals });
    }
  }
  cachedCaseFoldTable = { byCode, entries };
  return cachedCaseFoldTable;
}

function lowerBoundCaseFold(entries: readonly CaseFoldEntry[], target: number): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const entry = entries[mid];
    if (entry && entry.code < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function expandCaseInsensitive(intervals: readonly CharInterval[]): CharInterval[] {
  if (intervals.length === 0) return [];
  if (intervals.length === 1 && intervals[0]?.[0] === 0 && intervals[0]?.[1] === 0xffff) {
    return ALL_INTERVALS;
  }
  const { byCode, entries } = getCaseFoldTable();
  const extra: CharInterval[] = [...intervals];
  for (const [lo, hi] of intervals) {
    if (hi - lo <= 64) {
      for (let c = lo; c <= hi; c += 1) {
        const equiv = byCode.get(c);
        if (equiv) {
          extra.push(...equiv);
        }
      }
    } else {
      for (let idx = lowerBoundCaseFold(entries, lo); idx < entries.length; idx += 1) {
        const entry = entries[idx];
        if (!entry || entry.code > hi) break;
        extra.push(...entry.intervals);
      }
    }
  }
  return normalizeIntervals(extra);
}

const ALL_INTERVALS: CharInterval[] = [[0, 0xffff]];
const DIGIT_INTERVALS: CharInterval[] = [[48, 57]];
const NON_DIGIT_INTERVALS: CharInterval[] = invertIntervals(DIGIT_INTERVALS);
const WORD_INTERVALS: CharInterval[] = normalizeIntervals([
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122],
]);
const NON_WORD_INTERVALS: CharInterval[] = invertIntervals(WORD_INTERVALS);
const SPACE_INTERVALS: CharInterval[] = normalizeIntervals([
  [9, 13],
  [32, 32],
  [160, 160],
  [5760, 5760],
  [8192, 8202],
  [8232, 8233],
  [8239, 8239],
  [8287, 8287],
  [12288, 12288],
  [65279, 65279],
]);
const NON_SPACE_INTERVALS: CharInterval[] = invertIntervals(SPACE_INTERVALS);
const DOT_INTERVALS: CharInterval[] = invertIntervals([
  [10, 10],
  [13, 13],
  [8232, 8233],
]);

function shorthandIntervals(code: string): CharInterval[] {
  switch (code) {
    case "d":
      return DIGIT_INTERVALS;
    case "D":
      return NON_DIGIT_INTERVALS;
    case "w":
      return WORD_INTERVALS;
    case "W":
      return NON_WORD_INTERVALS;
    case "s":
      return SPACE_INTERVALS;
    case "S":
      return NON_SPACE_INTERVALS;
    default:
      return ALL_INTERVALS;
  }
}

function parseHexEscapeCode(
  pattern: string,
  start: number,
  digits: number,
): { code: number; next: number } | null {
  const slice = pattern.slice(start, start + digits);
  if (slice.length !== digits || !/^[0-9a-fA-F]+$/.test(slice)) return null;
  return { code: Number.parseInt(slice, 16), next: start + digits };
}

function parseBracedUnicodeEscape(
  pattern: string,
  start: number,
  label: string,
): { code: number; hexStr: string; next: number } | null {
  if (pattern[start] !== "{") return null;
  const m = /^\{([0-9a-fA-F]+)\}/.exec(pattern.slice(start));
  if (!m) return null;
  const hexStr = m[1] ?? "";
  const code = Number.parseInt(hexStr, 16);
  if (!Number.isFinite(code) || code > 0x10ffff) {
    throw new Error(
      `Invalid regular expression in ${label}: out-of-range Unicode escape \\u{${hexStr}}.`,
    );
  }
  return { code, hexStr, next: start + m[0].length };
}

function makeLiteralIntervals(code: number, flags: ParserFlags): CharInterval[] {
  const base: CharInterval[] = [[code, code]];
  return flags.caseInsensitive ? expandCaseInsensitive(base) : base;
}

function unicodeCodePointIntervals(code: number, flags: ParserFlags): CharInterval[] {
  if (code <= 0xffff) {
    return makeLiteralIntervals(code, flags);
  }
  const cp = code - 0x10000;
  const hi = 0xd800 + (cp >> 10);
  const lo = 0xdc00 + (cp & 0x3ff);
  return normalizeIntervals([
    [hi, hi],
    [lo, lo],
  ]);
}

function readEscape(
  pattern: string,
  pos: number,
  flags: ParserFlags,
  label: string,
):
  | { kind: "charset"; intervals: CharInterval[]; next: number; implicitRepeat?: RegexQuantifier }
  | { kind: "anchor"; char: "\\b" | "\\B"; next: number } {
  const ch = pattern[pos];
  if (ch === undefined) {
    throw new Error(`Invalid regular expression in ${label}: trailing backslash.`);
  }
  if (ch >= "0" && ch <= "9") {
    throw new Error(
      `Unsafe regular expression in ${label}: backreferences and legacy octal escapes are not allowed.`,
    );
  }
  if (ch === "k") {
    throw new Error(`Unsafe regular expression in ${label}: backreferences are not allowed.`);
  }
  if (ch === "b" || ch === "B") {
    return { kind: "anchor", char: ch === "b" ? "\\b" : "\\B", next: pos + 1 };
  }
  if (ch === "d" || ch === "D" || ch === "w" || ch === "W" || ch === "s" || ch === "S") {
    return { kind: "charset", intervals: shorthandIntervals(ch), next: pos + 1 };
  }
  switch (ch) {
    case "n":
      return { kind: "charset", intervals: [[0x0a, 0x0a]], next: pos + 1 };
    case "r":
      return { kind: "charset", intervals: [[0x0d, 0x0d]], next: pos + 1 };
    case "t":
      return { kind: "charset", intervals: [[0x09, 0x09]], next: pos + 1 };
    case "f":
      return { kind: "charset", intervals: [[0x0c, 0x0c]], next: pos + 1 };
    case "v":
      return { kind: "charset", intervals: [[0x0b, 0x0b]], next: pos + 1 };
    case "x": {
      const hex = parseHexEscapeCode(pattern, pos + 1, 2);
      if (hex) {
        return { kind: "charset", intervals: makeLiteralIntervals(hex.code, flags), next: hex.next };
      }
      return { kind: "charset", intervals: makeLiteralIntervals(0x78, flags), next: pos + 1 };
    }
    case "u": {
      const braced = parseBracedUnicodeEscape(pattern, pos + 1, label);
      if (braced) {
        // Decode \u{H...} accurately AND union with Annex B non-/u literal 'u' so both
        // (?:a|\u{61})+$ and (?:u|\u{61})+$ are caught as overlapping. When H... is pure
        // decimal digits, Annex B non-/u also interprets \u{N} as a fixed repeat u{N}.
        const intervals = unionIntervals(
          unicodeCodePointIntervals(braced.code, flags),
          makeLiteralIntervals(0x75, flags),
        );
        if (/^\d+$/.test(braced.hexStr)) {
          const repeatCount = Number.parseInt(braced.hexStr, 10);
          if (repeatCount > MAX_SAFE_REGEX_FIXED_REPEAT) {
            throw new Error(
              `Unsafe regular expression in ${label}: fixed repetition count {${repeatCount}} exceeds maximum of ${MAX_SAFE_REGEX_FIXED_REPEAT}.`,
            );
          }
          return {
            kind: "charset",
            intervals,
            next: braced.next,
            implicitRepeat: { min: repeatCount, max: repeatCount },
          };
        }
        return { kind: "charset", intervals, next: braced.next };
      }
      const hex = parseHexEscapeCode(pattern, pos + 1, 4);
      if (hex) {
        return { kind: "charset", intervals: makeLiteralIntervals(hex.code, flags), next: hex.next };
      }
      return { kind: "charset", intervals: makeLiteralIntervals(0x75, flags), next: pos + 1 };
    }
    case "c":
      throw new Error(`Unsafe regular expression in ${label}: control escapes are not allowed.`);
    default:
      return {
        kind: "charset",
        intervals: makeLiteralIntervals(ch.charCodeAt(0), flags),
        next: pos + 1,
      };
  }
}

function readCharClassItem(
  pattern: string,
  pos: number,
  label: string,
):
  | { kind: "single"; code: number; next: number }
  | {
      kind: "set";
      intervals: CharInterval[];
      next: number;
      /** Codes that can act as a range start (when appearing on the left of `-`). */
      rangeEndCodes?: readonly number[];
      /** Codes that can act as a range end (when appearing on the right of `-`). */
      rangeStartCodes?: readonly number[];
    } {
  const ch = pattern[pos];
  if (ch === undefined) {
    throw new Error(`Invalid regular expression in ${label}: unclosed character class.`);
  }
  if (ch !== "\\") {
    return { kind: "single", code: ch.charCodeAt(0), next: pos + 1 };
  }
  const esc = pattern[pos + 1];
  if (esc === undefined) {
    throw new Error(`Invalid regular expression in ${label}: trailing backslash in character class.`);
  }
  if (esc >= "0" && esc <= "9") {
    throw new Error(
      `Unsafe regular expression in ${label}: legacy octal escapes are not allowed in character classes.`,
    );
  }
  if (esc === "d" || esc === "D" || esc === "w" || esc === "W" || esc === "s" || esc === "S") {
    return { kind: "set", intervals: shorthandIntervals(esc), next: pos + 2 };
  }
  switch (esc) {
    case "b":
      return { kind: "single", code: 0x08, next: pos + 2 };
    case "n":
      return { kind: "single", code: 0x0a, next: pos + 2 };
    case "r":
      return { kind: "single", code: 0x0d, next: pos + 2 };
    case "t":
      return { kind: "single", code: 0x09, next: pos + 2 };
    case "f":
      return { kind: "single", code: 0x0c, next: pos + 2 };
    case "v":
      return { kind: "single", code: 0x0b, next: pos + 2 };
    case "x": {
      const hex = parseHexEscapeCode(pattern, pos + 2, 2);
      if (hex) return { kind: "single", code: hex.code, next: hex.next };
      return { kind: "single", code: 0x78, next: pos + 2 };
    }
    case "u": {
      const braced = parseBracedUnicodeEscape(pattern, pos + 2, label);
      if (braced) {
        // Decode \u{H...} accurately AND union with Annex B non-/u literal class chars
        // ('u', '{', hex digits, '}') so BOTH (?:a|[\u{61}])+$ and (?:u|[\u{61}])+$
        // are rejected fail-closed.
        const annexBChars: CharInterval[] = [
          [0x75, 0x75],
          [0x7b, 0x7b],
          [0x7d, 0x7d],
        ];
        for (let k = 0; k < braced.hexStr.length; k += 1) {
          const c = braced.hexStr.charCodeAt(k);
          annexBChars.push([c, c]);
        }
        const decoded = unicodeCodePointIntervals(braced.code, {
          caseInsensitive: false,
          dotAll: false,
          multiline: false,
        });
        return {
          kind: "set",
          intervals: unionIntervals(decoded, annexBChars),
          next: braced.next,
          // In Annex B non-/u mode, \u{...} starts with literal 'u' (0x75) and ends with '}' (0x7d),
          // so [a-\u{7a}] forms range a-u and [\u{61}-\u00ff] forms range }-\u00ff; include both
          // Annex B and Unicode code-point endpoints so ranges on either side never miss overlap.
          rangeStartCodes: braced.code <= 0xffff ? [0x75, braced.code] : [0x75],
          rangeEndCodes: braced.code <= 0xffff ? [0x7d, braced.code] : [0x7d],
        };
      }
      const hex = parseHexEscapeCode(pattern, pos + 2, 4);
      if (hex) return { kind: "single", code: hex.code, next: hex.next };
      return { kind: "single", code: 0x75, next: pos + 2 };
    }
    case "c":
      throw new Error(
        `Unsafe regular expression in ${label}: control escapes are not allowed in character classes.`,
      );
    default:
      return { kind: "single", code: esc.charCodeAt(0), next: pos + 2 };
  }
}

function readCharClass(
  pattern: string,
  start: number,
  flags: ParserFlags,
  label: string,
): { intervals: CharInterval[]; next: number } {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === "^") {
    negated = true;
    i += 1;
  }
  const raw: CharInterval[] = [];
  while (i < pattern.length) {
    if (pattern[i] === "]") {
      let intervals = normalizeIntervals(raw);
      if (flags.caseInsensitive) {
        intervals = expandCaseInsensitive(intervals);
      }
      if (negated) {
        intervals = invertIntervals(intervals);
      }
      return { intervals, next: i + 1 };
    }
    const item = readCharClassItem(pattern, i, label);
    const leftCodes =
      item.kind === "single" ? [item.code] : item.rangeEndCodes;
    if (
      leftCodes &&
      pattern[item.next] === "-" &&
      item.next + 1 < pattern.length &&
      pattern[item.next + 1] !== "]"
    ) {
      const endItem = readCharClassItem(pattern, item.next + 1, label);
      const rightCodes =
        endItem.kind === "single" ? [endItem.code] : endItem.rangeStartCodes;
      if (item.kind === "single" && endItem.kind === "single") {
        const lo = Math.min(item.code, endItem.code);
        const hi = Math.max(item.code, endItem.code);
        raw.push([lo, hi]);
      } else {
        if (item.kind === "single") {
          raw.push([item.code, item.code]);
        } else {
          raw.push(...item.intervals);
        }
        raw.push([0x2d, 0x2d]);
        if (endItem.kind === "single") {
          raw.push([endItem.code, endItem.code]);
        } else {
          raw.push(...endItem.intervals);
        }
        if (rightCodes) {
          for (const lc of leftCodes) {
            for (const rc of rightCodes) {
              if (lc <= rc) {
                raw.push([lc, rc]);
              }
            }
          }
        }
      }
      i = endItem.next;
    } else {
      if (item.kind === "single") {
        raw.push([item.code, item.code]);
      } else {
        raw.push(...item.intervals);
      }
      i = item.next;
    }
  }
  throw new Error(`Invalid regular expression in ${label}: unclosed character class.`);
}

function readQuantifier(
  pattern: string,
  pos: number,
  label: string,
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
      if (max !== Infinity) {
        if (min === max && max > MAX_SAFE_REGEX_FIXED_REPEAT) {
          throw new Error(
            `Unsafe regular expression in ${label}: fixed repetition count {${min}} exceeds maximum of ${MAX_SAFE_REGEX_FIXED_REPEAT}.`,
          );
        }
        if (min !== max && max > MAX_SAFE_REGEX_VARIABLE_REPEAT) {
          throw new Error(
            `Unsafe regular expression in ${label}: variable repetition range {${min},${max}} exceeds maximum of ${MAX_SAFE_REGEX_VARIABLE_REPEAT}.`,
          );
        }
      }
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
  flags: ParserFlags,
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
      if (depth === 0) {
        throw new Error(`Invalid regular expression in ${label}: unmatched closing parenthesis.`);
      }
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
      let childFlags: ParserFlags = flags;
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
          if (endName === -1) {
            throw new Error(`Invalid regular expression in ${label}: unclosed named group.`);
          }
          bodyStart = endName + 1;
        } else {
          const modMatch = /^([ims]*)(?:-([ims]*))?:/.exec(afterQ);
          if (!modMatch) {
            throw new Error(
              `Unsafe regular expression in ${label}: unsupported group syntax is not allowed.`,
            );
          }
          const add = modMatch[1] ?? "";
          const remove = modMatch[2] ?? "";
          childFlags = {
            caseInsensitive: (flags.caseInsensitive || add.includes("i")) && !remove.includes("i"),
            dotAll: (flags.dotAll || add.includes("s")) && !remove.includes("s"),
            multiline: (flags.multiline || add.includes("m")) && !remove.includes("m"),
          };
          bodyStart += 1 + modMatch[0].length;
        }
      }
      const sub = parseGroupBranches(pattern, bodyStart, depth + 1, state, childFlags, label);
      pos = sub.next;
      atom = { kind: "group", branches: sub.branches, min: 1, max: 1 };
    } else if (ch === "[") {
      const cc = readCharClass(pattern, pos, flags, label);
      pos = cc.next;
      atom = { kind: "charset", intervals: cc.intervals, min: 1, max: 1 };
    } else if (ch === "\\") {
      const esc = readEscape(pattern, pos + 1, flags, label);
      pos = esc.next;
      if (esc.kind === "charset") {
        if (esc.implicitRepeat) {
          state.quantifierCount += 1;
          if (state.quantifierCount > MAX_SAFE_REGEX_QUANTIFIERS) {
            throw new Error(
              `Unsafe regular expression in ${label}: exceeds maximum of ${MAX_SAFE_REGEX_QUANTIFIERS} quantifiers.`,
            );
          }
          atom = {
            kind: "charset",
            intervals: esc.intervals,
            min: esc.implicitRepeat.min,
            max: esc.implicitRepeat.max,
          };
          if (readQuantifier(pattern, pos, label)) {
            throw new Error(
              `Unsafe regular expression in ${label}: nested quantifiers are not allowed.`,
            );
          }
          current.push(atom);
          continue;
        }
        atom = { kind: "charset", intervals: esc.intervals, min: 1, max: 1 };
      } else {
        atom = { kind: "anchor", char: esc.char, min: 1, max: 1 };
      }
    } else if (ch === ".") {
      pos += 1;
      atom = {
        kind: "charset",
        intervals: flags.dotAll ? ALL_INTERVALS : DOT_INTERVALS,
        min: 1,
        max: 1,
      };
    } else if (ch === "^" || ch === "$") {
      pos += 1;
      atom = {
        kind: "anchor",
        char: ch === "^" ? (flags.multiline ? "^m" : "^") : "$",
        min: 1,
        max: 1,
      };
    } else {
      pos += 1;
      atom = {
        kind: "charset",
        intervals: makeLiteralIntervals((ch ?? "").charCodeAt(0), flags),
        min: 1,
        max: 1,
      };
    }

    const qRes = readQuantifier(pattern, pos, label);
    if (qRes) {
      if (atom.kind === "anchor" && (qRes.q.min !== 1 || qRes.q.max !== 1)) {
        throw new Error(
          `Unsafe regular expression in ${label}: quantified anchors are not allowed.`,
        );
      }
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

  if (depth > 0) {
    throw new Error(`Invalid regular expression in ${label}: unclosed group.`);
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

function branchCanMatchEmpty(branch: readonly RegexAtom[]): boolean {
  for (const atom of branch) {
    if (atom.min === 0 || atom.kind === "anchor") {
      continue;
    }
    if (atom.kind === "charset") {
      return false;
    }
    if (atom.kind === "group") {
      if (!atom.branches.some((b) => branchCanMatchEmpty(b))) {
        return false;
      }
    }
  }
  return true;
}

function branchFirstCharIntervals(branch: readonly RegexAtom[]): CharInterval[] {
  let result: CharInterval[] = [];
  for (const atom of branch) {
    if (atom.kind === "anchor" || atom.max === 0) {
      continue;
    }
    if (atom.kind === "charset") {
      result = unionIntervals(result, atom.intervals);
      if (atom.min >= 1) {
        return result;
      }
      continue;
    }
    if (atom.kind === "group") {
      for (const sub of atom.branches) {
        result = unionIntervals(result, branchFirstCharIntervals(sub));
      }
      if (atom.min >= 1 && !atom.branches.some((b) => branchCanMatchEmpty(b))) {
        return result;
      }
      continue;
    }
  }
  return result;
}

function collectGroupCharIntervals(branches: readonly RegexAtom[][]): CharInterval[] {
  let acc: CharInterval[] = [];
  for (const branch of branches) {
    for (const atom of branch) {
      if (atom.max === 0) continue;
      if (atom.kind === "charset") {
        acc = unionIntervals(acc, atom.intervals);
      } else if (atom.kind === "group") {
        acc = unionIntervals(acc, collectGroupCharIntervals(atom.branches));
      }
    }
  }
  return acc;
}

function hasOverlappingBranchFirstSets(branches: readonly RegexAtom[][]): boolean {
  const firstSets: CharInterval[][] = [];
  for (const alt of branches) {
    const first = branchFirstCharIntervals(alt);
    if (first.length === 0) {
      return true;
    }
    for (const prev of firstSets) {
      if (intervalsOverlap(prev, first)) {
        return true;
      }
    }
    firstSets.push(first);
  }
  return false;
}

function countEffectiveGroupAlternatives(branches: readonly RegexAtom[][]): number {
  if (branches.length > 1) {
    return branches.length;
  }
  const onlyBranch = branches[0];
  if (!onlyBranch) return 1;
  let product = 1;
  for (const atom of onlyBranch) {
    if (atom.kind === "group" && atom.max >= 1) {
      const inner = countEffectiveGroupAlternatives(atom.branches);
      product = Math.min(MAX_SAFE_REGEX_BRANCH_FACTOR + 1, product * inner);
    }
  }
  return product;
}

function branchStartsWithCaret(atoms: readonly RegexAtom[]): boolean {
  const first = atoms[0];
  if (!first) return false;
  if (first.kind === "anchor") {
    return first.char === "^";
  }
  if (first.kind === "group" && first.min >= 1) {
    return first.branches.length > 0 && first.branches.every(branchStartsWithCaret);
  }
  return false;
}

function computeBranchingFactor(
  atoms: readonly RegexAtom[],
  state: { ambiguousAlternationCount: number },
  label: string,
  isTopLevel = false,
): {
  factor: number;
  hasVariableRepeat: boolean;
  hasUnboundedRepeat: boolean;
  hasLargeFixedRepeat: boolean;
} {
  let seqFactor = 1;
  let hasVariableRepeat = false;
  let hasUnboundedRepeat = false;
  let hasLargeFixedRepeat = false;
  const startAnchored = isTopLevel ? branchStartsWithCaret(atoms) : false;

  const checkLimit = () => {
    const effectiveLimit =
      isTopLevel && !startAnchored && hasUnboundedRepeat
        ? MAX_SAFE_REGEX_UNANCHORED_UNBOUNDED_BRANCH_FACTOR
        : hasVariableRepeat || hasLargeFixedRepeat
          ? MAX_SAFE_REGEX_VARIABLE_REPEAT_BRANCH_FACTOR
          : MAX_SAFE_REGEX_BRANCH_FACTOR;
    if (seqFactor > effectiveLimit) {
      throw new Error(
        `Unsafe regular expression in ${label}: alternation branching factor exceeds maximum of ${effectiveLimit}.`,
      );
    }
  };

  for (const atom of atoms) {
    if (atom.max === 0 || atom.kind === "anchor") {
      continue;
    }

    if (atom.kind === "charset") {
      if (atom.max === Infinity) {
        hasUnboundedRepeat = true;
        hasVariableRepeat = true;
        checkLimit();
      } else if (atom.min === 0 && atom.max === 1) {
        seqFactor = Math.min(MAX_SAFE_REGEX_BRANCH_FACTOR + 1, seqFactor * 2);
        checkLimit();
      } else if (atom.max > 1 && atom.min !== atom.max) {
        hasVariableRepeat = true;
        checkLimit();
      } else if (atom.min === atom.max && atom.max > MAX_SAFE_REGEX_LARGE_FIXED_REPEAT) {
        hasLargeFixedRepeat = true;
        checkLimit();
      }
      continue;
    }

    if (atom.max > 1) {
      // Repeating groups already disallow inner ambiguous alternations (via validateAlternations)
      // and inner quantifiers (via groupHasInnerQuantifier).
      if (atom.max === Infinity) {
        hasUnboundedRepeat = true;
      }
      if (atom.min !== atom.max) {
        hasVariableRepeat = true;
      } else if (atom.max > MAX_SAFE_REGEX_LARGE_FIXED_REPEAT) {
        hasLargeFixedRepeat = true;
      }
      checkLimit();
      continue;
    }

    const branchResults = atom.branches.map((branch) =>
      computeBranchingFactor(branch, state, label, false),
    );
    const branchFactors = branchResults.map((r) => r.factor);
    if (branchResults.some((r) => r.hasVariableRepeat)) {
      hasVariableRepeat = true;
    }
    if (branchResults.some((r) => r.hasUnboundedRepeat)) {
      hasUnboundedRepeat = true;
    }
    if (branchResults.some((r) => r.hasLargeFixedRepeat)) {
      hasLargeFixedRepeat = true;
    }

    const isMultiBranch = atom.branches.length > 1;
    const isOptional = atom.min === 0;
    const isAmbiguousMultiBranch =
      isMultiBranch &&
      (atom.branches.some(branchCanMatchEmpty) || hasOverlappingBranchFirstSets(atom.branches));

    if (isAmbiguousMultiBranch) {
      state.ambiguousAlternationCount += 1;
      if (state.ambiguousAlternationCount > MAX_SAFE_REGEX_AMBIGUOUS_ALTERNATIONS) {
        throw new Error(
          `Unsafe regular expression in ${label}: exceeds maximum of ${MAX_SAFE_REGEX_AMBIGUOUS_ALTERNATIONS} ambiguous alternations.`,
        );
      }
    }

    let atomFactor: number;
    if (isAmbiguousMultiBranch) {
      let sum = 0;
      for (const f of branchFactors) {
        sum += f;
      }
      atomFactor = sum + (isOptional ? 1 : 0);
    } else if (isMultiBranch && isOptional) {
      let sum = 0;
      for (const f of branchFactors) {
        sum += f;
      }
      atomFactor = sum + 1;
    } else if (isMultiBranch) {
      let maxBranch = 1;
      for (const f of branchFactors) {
        if (f > maxBranch) maxBranch = f;
      }
      atomFactor = maxBranch;
    } else {
      const innerFactor = branchFactors[0] ?? 1;
      if (isOptional) {
        const effectiveAlts = countEffectiveGroupAlternatives(atom.branches);
        if (effectiveAlts > 1) {
          atomFactor = Math.max(innerFactor * 2, effectiveAlts + 1);
        } else {
          atomFactor = innerFactor * 2;
        }
      } else {
        atomFactor = innerFactor;
      }
    }

    atomFactor = Math.min(MAX_SAFE_REGEX_BRANCH_FACTOR + 1, atomFactor);
    seqFactor = Math.min(MAX_SAFE_REGEX_BRANCH_FACTOR + 1, seqFactor * atomFactor);
    checkLimit();
  }
  return { factor: seqFactor, hasVariableRepeat, hasUnboundedRepeat, hasLargeFixedRepeat };
}

function validateAlternations(
  branches: readonly RegexAtom[][],
  label: string,
  inRepeatingAncestor: boolean,
): void {
  for (const branch of branches) {
    for (const atom of branch) {
      if (atom.kind !== "group") continue;
      if (atom.max > 1 && groupHasInnerQuantifier(atom.branches)) {
        throw new Error(
          `Unsafe regular expression in ${label}: nested quantifiers are not allowed.`,
        );
      }
      const inRepeat = inRepeatingAncestor || atom.max > 1;
      if (inRepeat && atom.branches.length > 1) {
        const firstSets: CharInterval[][] = [];
        for (const alt of atom.branches) {
          if (branchCanMatchEmpty(alt)) {
            throw new Error(
              `Unsafe regular expression in ${label}: ambiguous alternation inside repeating group is not allowed.`,
            );
          }
          const first = branchFirstCharIntervals(alt);
          if (first.length === 0) {
            throw new Error(
              `Unsafe regular expression in ${label}: ambiguous alternation inside repeating group is not allowed.`,
            );
          }
          for (const prev of firstSets) {
            if (intervalsOverlap(prev, first)) {
              throw new Error(
                `Unsafe regular expression in ${label}: ambiguous alternation inside repeating group is not allowed.`,
              );
            }
          }
          firstSets.push(first);
        }
      }
      validateAlternations(atom.branches, label, inRepeat);
    }
  }
}

function addUniqueIntervalSet(target: CharInterval[][], candidate: CharInterval[]): void {
  if (!target.some((existing) => intervalsEqual(existing, candidate))) {
    target.push(candidate);
  }
}

function filterActiveThroughGroupOnce(
  branches: readonly RegexAtom[][],
  incoming: readonly CharInterval[][],
  label: string,
): CharInterval[][] {
  const out: CharInterval[][] = [];
  for (const branch of branches) {
    const res = analyzeSequence(branch, incoming, label);
    for (const u of res.exitUnbounded) {
      addUniqueIntervalSet(out, u);
    }
  }
  return out;
}

function analyzeSequence(
  atoms: readonly RegexAtom[],
  incomingUnbounded: readonly CharInterval[][],
  label: string,
): { exitUnbounded: CharInterval[][]; unboundedCount: number } {
  let activeUnbounded: CharInterval[][] = [...incomingUnbounded];
  let unboundedCount = 0;

  for (const atom of atoms) {
    if (atom.kind === "anchor") {
      continue;
    }

    const isVariableRepeat = atom.max === Infinity || (atom.max > 1 && atom.min !== atom.max);

    if (atom.kind === "charset") {
      if (isVariableRepeat) {
        if (activeUnbounded.some((u) => intervalsOverlap(u, atom.intervals))) {
          throw new Error(
            `Unsafe regular expression in ${label}: overlapping unbounded quantifiers are not allowed.`,
          );
        }
        unboundedCount += 1;
        if (unboundedCount > MAX_SAFE_REGEX_UNBOUNDED_PER_BRANCH) {
          throw new Error(
            `Unsafe regular expression in ${label}: too many unbounded quantifiers in sequence.`,
          );
        }
        if (atom.min >= 1) {
          activeUnbounded = activeUnbounded.filter((u) => intervalsOverlap(u, atom.intervals));
        }
        addUniqueIntervalSet(activeUnbounded, atom.intervals);
      } else if (atom.min >= 1) {
        activeUnbounded = activeUnbounded.filter((u) => intervalsOverlap(u, atom.intervals));
      }
      continue;
    }

    // atom.kind === "group"
    if (isVariableRepeat) {
      const groupChars = collectGroupCharIntervals(atom.branches);
      if (activeUnbounded.some((u) => intervalsOverlap(u, groupChars))) {
        throw new Error(
          `Unsafe regular expression in ${label}: overlapping unbounded quantifiers are not allowed.`,
        );
      }
      unboundedCount += 1;
      if (unboundedCount > MAX_SAFE_REGEX_UNBOUNDED_PER_BRANCH) {
        throw new Error(
          `Unsafe regular expression in ${label}: too many unbounded quantifiers in sequence.`,
        );
      }
      if (atom.min >= 1) {
        activeUnbounded = filterActiveThroughGroupOnce(atom.branches, activeUnbounded, label);
      }
      addUniqueIntervalSet(activeUnbounded, groupChars);
    } else if (atom.max > 1) {
      // fixed repeat (min === max > 1); groupHasInnerQuantifier guarantees 0 inner quantifiers here
      if (atom.min >= 1) {
        activeUnbounded = filterActiveThroughGroupOnce(atom.branches, activeUnbounded, label);
      }
    } else if (atom.max === 1) {
      const nextActive: CharInterval[][] = [];
      let maxBranchUnbounded = 0;
      if (atom.min === 0) {
        for (const u of activeUnbounded) {
          addUniqueIntervalSet(nextActive, u);
        }
      }
      for (const branch of atom.branches) {
        const branchRes = analyzeSequence(branch, activeUnbounded, label);
        if (branchRes.unboundedCount > maxBranchUnbounded) {
          maxBranchUnbounded = branchRes.unboundedCount;
        }
        for (const u of branchRes.exitUnbounded) {
          addUniqueIntervalSet(nextActive, u);
        }
      }
      unboundedCount += maxBranchUnbounded;
      if (unboundedCount > MAX_SAFE_REGEX_UNBOUNDED_PER_BRANCH) {
        throw new Error(
          `Unsafe regular expression in ${label}: too many unbounded quantifiers in sequence.`,
        );
      }
      activeUnbounded = nextActive;
    }
  }

  return { exitUnbounded: activeUnbounded, unboundedCount };
}

/** Every character set an unbounded quantifier (`*`, `+`, `{n,}`) in the pattern can consume. */
function unboundedCharSets(branches: readonly RegexAtom[][]): CharInterval[][] {
  const out: CharInterval[][] = [];
  for (const branch of branches) {
    for (const atom of branch) {
      if (atom.kind === "charset" && atom.max === Infinity) {
        out.push(atom.intervals);
      } else if (atom.kind === "group") {
        if (atom.max === Infinity) out.push(collectGroupCharIntervals(atom.branches));
        out.push(...unboundedCharSets(atom.branches));
      }
    }
  }
  return out;
}

/**
 * True when matching takes time in proportion to the text. The engine tries a match at every
 * position; that is quadratic only when an unbounded quantifier can run on over characters
 * that could also begin a match (`\d+x` on "1111…"), so that many attempts each scan far. It
 * cannot when there is no unbounded quantifier, when every branch is pinned to the start of
 * the text by `^`, or when no unbounded quantifier can consume a character a match can start
 * with (`Saved \d+ files`): then each scan ends before the next place a match could begin.
 */
function matchTimeIsLinear(branches: readonly RegexAtom[][]): boolean {
  const unbounded = unboundedCharSets(branches);
  if (unbounded.length === 0) return true;
  if (branches.length > 0 && branches.every(branchStartsWithCaret)) return true;
  let starts: CharInterval[] = [];
  for (const branch of branches) {
    if (branchCanMatchEmpty(branch)) return false;
    starts = unionIntervals(starts, branchFirstCharIntervals(branch));
  }
  return !unbounded.some((set) => intervalsOverlap(set, starts));
}

/** Longest a match may be for text over the limit to be matched in overlapping windows. */
const MAX_WINDOWED_MATCH_LENGTH = MAX_SAFE_REGEX_INPUT_LENGTH / 4;

/** The most characters any match of the pattern can span (Infinity when it has no limit). */
function maxMatchLength(branches: readonly RegexAtom[][]): number {
  let longest = 0;
  for (const branch of branches) {
    let total = 0;
    for (const atom of branch) {
      if (atom.kind === "anchor" || atom.max === 0) continue;
      const each = atom.kind === "charset" ? 1 : maxMatchLength(atom.branches);
      if (each > 0) total += each * atom.max;
    }
    longest = Math.max(longest, total);
  }
  return longest;
}

/**
 * How text longer than a pattern's limit can still be matched exactly, a piece at a time, or
 * why it cannot be.
 */
type LongTextPlan =
  /** Every match is at most `overlap - 1` long: overlapping windows find all of them. */
  | { kind: "windows"; overlap: number }
  /** No match can contain a line break: runs of whole lines find all of them. */
  | { kind: "lines" }
  | { kind: "refuse"; why: string };

function planLongText(branches: readonly RegexAtom[][], linear: boolean): LongTextPlan {
  if (!linear) {
    return {
      kind: "refuse",
      why:
        `this pattern has a repeat (+, * or {n,}) that can run over characters a match can ` +
        `start with, so matching it can take time that grows with the square of the text, ` +
        `and it is only run on up to ${MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH} characters. ` +
        `Starting it with ^, or giving the repeat an upper bound such as {1,200}, lifts this.`,
    };
  }
  const longest = maxMatchLength(branches);
  if (longest <= MAX_WINDOWED_MATCH_LENGTH) return { kind: "windows", overlap: longest + 1 };
  if (!intervalsOverlap(collectGroupCharIntervals(branches), [[0x0a, 0x0a]])) {
    return { kind: "lines" };
  }
  return {
    kind: "refuse",
    why:
      `this pattern has no limit on how long a match is (+, * or {n,}) and can match across ` +
      `line breaks, so it cannot be checked a piece at a time, and it is only run on up to ` +
      `${MAX_SAFE_REGEX_INPUT_LENGTH} characters. Giving the repeat an upper bound such as ` +
      `{0,500}, or keeping it from matching line breaks, lifts this.`,
  };
}

const NO_LONG_TEXT: LongTextPlan = {
  kind: "refuse",
  why: "this pattern is not matched a piece at a time.",
};

/**
 * A RegExp that refuses (throws) when asked to match text longer than its limit, instead of
 * running for seconds. Every way of matching (`test`, `exec`, `String#match`, `replace`,
 * `split`, `matchAll`) goes through `exec`, so the limit holds for all of them. Longer text
 * goes through `testSafeRegex`, which matches it a piece at a time when that is exact.
 */
class SafeRegExp extends RegExp {
  readonly maxInputLength: number;
  readonly label: string;
  readonly longText: LongTextPlan;

  constructor(
    pattern: string | RegExp,
    flags?: string,
    label?: string,
    maxInputLength?: number,
    longText?: LongTextPlan,
  ) {
    super(pattern, flags);
    // split() and matchAll() build their own copy through the species constructor, passing
    // only (pattern, flags): the copy keeps the original's label and limit.
    const source = pattern instanceof SafeRegExp ? pattern : null;
    this.label = label ?? source?.label ?? "pattern";
    this.maxInputLength =
      maxInputLength ?? source?.maxInputLength ?? MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH;
    this.longText = longText ?? source?.longText ?? NO_LONG_TEXT;
  }

  override exec(input: string): RegExpExecArray | null {
    const text = String(input);
    if (text.length > this.maxInputLength) {
      throw new Error(
        `Refused to match ${this.label}: the text is ${text.length} characters, more than the ${this.maxInputLength} this pattern may safely be run on.`,
      );
    }
    return super.exec(text);
  }
}

/**
 * Compiles a pattern that came from a workflow, a skill or a check, after proving it cannot
 * backtrack catastrophically. The safety analysis runs on its own parse before the engine
 * sees the pattern, so whether a pattern is judged unsafe does not depend on which regular
 * expression syntax the running Node supports. The RegExp returned refuses text longer than
 * `MAX_SAFE_REGEX_INPUT_LENGTH`, or `MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH` for patterns
 * whose time can grow with the square of the text.
 */
export function compileSafeRegex(pattern: string, label = "pattern"): RegExp {
  if (typeof pattern !== "string") {
    throw new Error(`Invalid regular expression in ${label}: pattern must be a string.`);
  }
  if (pattern.length > MAX_SAFE_REGEX_LENGTH) {
    throw new Error(
      `Unsafe regular expression in ${label}: exceeds maximum length of ${MAX_SAFE_REGEX_LENGTH} characters.`,
    );
  }

  const parsed = parseGroupBranches(
    pattern,
    0,
    0,
    { quantifierCount: 0 },
    { caseInsensitive: false, dotAll: false, multiline: false },
    label,
  );
  validateAlternations(parsed.branches, label, false);
  const branchState = { ambiguousAlternationCount: 0 };
  for (const branch of parsed.branches) {
    computeBranchingFactor(branch, branchState, label, true);
    analyzeSequence(branch, [], label);
  }

  const linear = matchTimeIsLinear(parsed.branches);
  const maxInputLength = linear
    ? MAX_SAFE_REGEX_INPUT_LENGTH
    : MAX_SAFE_REGEX_BACKTRACKING_INPUT_LENGTH;
  try {
    return new SafeRegExp(
      pattern,
      undefined,
      label,
      maxInputLength,
      planLongText(parsed.branches, linear),
    );
  } catch (err) {
    throw new Error(
      `Invalid regular expression in ${label}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

/**
 * One piece of a long text: `text.slice(from, to)` is matched from index `start`, and a match
 * counts if it begins before index `end` (relative to `from`). The piece starts one character
 * before the part it covers, so `^`, `\b` and `\B` see the real character there, and reaches
 * past it far enough that no match begun in it can come near the piece's false end.
 */
interface TextPiece {
  from: number;
  to: number;
  start: number;
  end: number;
}

function* longTextPieces(regex: SafeRegExp, text: string): Generator<TextPiece> {
  const plan = regex.longText;
  const limit = regex.maxInputLength;
  const refuse = (why: string): Error =>
    new Error(`Refused to match ${regex.label}: the text is ${text.length} characters, and ${why}`);
  if (plan.kind === "refuse") throw refuse(plan.why);
  if (plan.kind === "windows") {
    const stride = limit - plan.overlap - 1;
    for (let begin = 0; begin < text.length; begin += stride) {
      const from = Math.max(0, begin - 1);
      const to = Math.min(text.length, begin + stride + plan.overlap);
      yield {
        from,
        to,
        start: begin - from,
        end: to === text.length ? Infinity : begin + stride - from,
      };
    }
    return;
  }
  // Runs of whole lines, each ending just after its line break (or at the end of the text).
  let begin = 0;
  let line = 1;
  while (begin < text.length) {
    const from = Math.max(0, begin - 1);
    let to = begin;
    while (to < text.length) {
      const brk = text.indexOf("\n", to);
      const next = brk === -1 ? text.length : brk + 1;
      if (next - from > limit) {
        if (to > begin) break;
        throw refuse(
          `line ${line} is ${next - begin} characters long, and this pattern has no limit on ` +
            `how long a match is (+, * or {n,}), so it is only run on up to ${limit} ` +
            `characters of one line. Giving the repeat an upper bound such as {1,200} lifts this.`,
        );
      }
      to = next;
      line += 1;
    }
    yield { from, to, start: begin - from, end: to === text.length ? Infinity : to - from };
    begin = to;
  }
}

function pieceMatches(scanner: RegExp, text: string, piece: TextPiece): boolean {
  scanner.lastIndex = piece.start;
  const found = scanner.exec(text.slice(piece.from, piece.to));
  return found !== null && found.index < piece.end;
}

function scannerFor(regex: SafeRegExp): RegExp {
  return new RegExp(regex.source, `${regex.flags.replace("g", "")}g`);
}

/**
 * Whether a pattern from `compileSafeRegex` matches anywhere in `text`, however long. Text
 * within the pattern's limit is matched whole. Longer text is matched a piece at a time, with
 * the same answer as matching it whole: in overlapping windows when a match has a bounded
 * length, or in runs of whole lines when no match can contain a line break. A pattern that
 * allows neither, or whose time can grow with the square of the text, is refused with an
 * error that says why. Yields to the event loop between pieces.
 */
export async function testSafeRegex(regex: RegExp, text: string): Promise<boolean> {
  if (!(regex instanceof SafeRegExp) || text.length <= regex.maxInputLength) {
    return regex.test(text);
  }
  const scanner = scannerFor(regex);
  for (const piece of longTextPieces(regex, text)) {
    if (pieceMatches(scanner, text, piece)) return true;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return false;
}

/** `testSafeRegex` without yielding, for callers that cannot wait. */
export function testSafeRegexSync(regex: RegExp, text: string): boolean {
  if (!(regex instanceof SafeRegExp) || text.length <= regex.maxInputLength) {
    return regex.test(text);
  }
  const scanner = scannerFor(regex);
  for (const piece of longTextPieces(regex, text)) {
    if (pieceMatches(scanner, text, piece)) return true;
  }
  return false;
}
