import { randomBytes } from "node:crypto";
import type { ApprovalCard } from "./missionApproval.ts";
import { withoutSecrets } from "./secrets.ts";
import { scrubCredentialTokens } from "./supportBundle.ts";

export interface PresenceSignals {
  screenLocked: boolean;
  idleSeconds: number;
  phoneOnLan: boolean;
}

export type PresenceState = "at_desk" | "away_from_desk";

export interface HandoffTicket {
  id: string;
  from: "desktop" | "mobile";
  to: "desktop" | "mobile";
  title?: string;
  summary: string;
  missionId?: string;
  missionTitle?: string;
  minimalPinnedOnly?: boolean;
  createdAt: number;
  expiresAt: number;
}

/** Minimal non-prose card safe for Bearer-only background notification polling. */
export interface PendingHandoffCard {
  id: string;
  title: string;
  missionTitle?: string;
  missionId?: string;
  from: "desktop" | "mobile";
  to: "desktop" | "mobile";
  createdAt: number;
  expiresAt: number;
}

export interface EscalationCard {
  card: ApprovalCard;
  sensitive: boolean;
  diffSummary?: string;
}

export const HANDOFF_TTL_MS = 5 * 60_000;
const MAX_TICKETS = 10;

const FORBIDDEN_HANDOFF_KEYS = new Set([
  "screenCapture",
  "screenshot",
  "screenFrame",
  "desktopChat",
  "localChat",
  "notifications",
  "rawNotice",
  "rawNotifications",
  "privateKey",
  "unlockKey",
  "sessionToken",
]);

/** Structured error thrown fail-closed whenever a local-only or tainted session tries to export handoff data. */
export class HandoffBlockedError extends Error {
  readonly blocked = true as const;
  readonly reason = "local-only-or-tainted-session" as const;
  readonly details: readonly string[];

  constructor(
    message = "Handoff blocked: session contains local-only or tainted context.",
    details: readonly string[] = [],
  ) {
    super(message);
    this.name = "HandoffBlockedError";
    this.details = details;
  }
}

/**
 * Inspects a handoff payload or session privacy descriptor and fails closed whenever
 * `sessionReadLocalOnly` or any taint flag (`tainted`, `readOutsideText`, `visualTaint`,
 * `mcpTaint`, or non-empty `taintReasons`) is present.
 */
export function evaluateHandoffPrivacy(input: Record<string, unknown>): {
  blocked: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  const pushUnique = (label: string): void => {
    const clean = label.trim().slice(0, 64);
    if (clean && !reasons.includes(clean)) reasons.push(clean);
  };

  const isTruthyTaintValue = (value: unknown): boolean => {
    if (value === true) return true;
    if (typeof value === "string") return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object" && value !== null) return true;
    return false;
  };

  const inspectRecord = (rec: Record<string, unknown>): void => {
    if (rec["sessionReadLocalOnly"] === true) pushUnique("sessionReadLocalOnly");
    if (rec["localOnly"] === true) pushUnique("localOnly");
    if (rec["tainted"] === true) pushUnique("tainted");
    if (isTruthyTaintValue(rec["readOutsideText"])) pushUnique("readOutsideText");
    if (isTruthyTaintValue(rec["visualTaint"])) pushUnique("visualTaint");
    if (isTruthyTaintValue(rec["mcpTaint"])) pushUnique("mcpTaint");
    const rawProvenance = rec["provenanceClass"];
    if (
      typeof rawProvenance === "string" &&
      /(?:^|_)(?:outside_tainted|tainted|local_only)$/i.test(rawProvenance.trim())
    ) {
      pushUnique(rawProvenance.trim().toLowerCase());
    }
    const rawReasons = rec["taintReasons"] ?? rec["reasons"];
    if (Array.isArray(rawReasons)) {
      for (const entry of rawReasons) {
        if (typeof entry === "string" && entry.trim().length > 0) {
          pushUnique(entry);
        }
      }
    }
  };

  inspectRecord(input);
  for (const nestedKey of ["taint", "privacy"] as const) {
    const nested = input[nestedKey];
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
      inspectRecord(nested as Record<string, unknown>);
    }
  }

  return { blocked: reasons.length > 0, reasons };
}

/** Derives whether the user is currently at the physical desktop or away. */
export function derivePresence(signals: PresenceSignals): PresenceState {
  if (signals.screenLocked || signals.idleSeconds >= 300) {
    return "away_from_desk";
  }
  return "at_desk";
}

const DATA_IMAGE_PREFIX_RE = /data:image\//gi;

function isAsciiWs(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11;
}

function isSubtypeChar(ch: number): boolean {
  return (
    (ch >= 97 && ch <= 122) || // a-z
    (ch >= 65 && ch <= 90) || // A-Z
    (ch >= 48 && ch <= 57) || // 0-9
    ch === 43 ||
    ch === 45 ||
    ch === 46 // + - .
  );
}

/** RFC 2045 §5.1 `token` character set (`!#$%&'*+-.^_`|~` + ASCII alphanumerics). */
function isParamTokenChar(ch: number): boolean {
  return (
    isSubtypeChar(ch) ||
    ch === 33 || // !
    ch === 35 || // #
    ch === 36 || // $
    ch === 37 || // %
    ch === 38 || // &
    ch === 39 || // '
    ch === 42 || // *
    ch === 94 || // ^
    ch === 95 || // _
    ch === 96 || // `
    ch === 124 || // |
    ch === 126 // ~
  );
}

function isTagNameStart(ch: number): boolean {
  return (ch >= 97 && ch <= 122) || (ch >= 65 && ch <= 90);
}

function isTagNameChar(ch: number): boolean {
  return (
    (ch >= 97 && ch <= 122) ||
    (ch >= 65 && ch <= 90) ||
    (ch >= 48 && ch <= 57) ||
    ch === 58 || // :
    ch === 95 || // _
    ch === 45 // -
  );
}

function isTokenStopChar(ch: number): boolean {
  return isAsciiWs(ch) || ch === 34 || ch === 39 || ch === 60 || ch === 62; // " ' < >
}

function skipWs(raw: string, pos: number, limit = raw.length): number {
  let i = pos;
  while (i < limit && isAsciiWs(raw.charCodeAt(i))) i += 1;
  return i;
}

function hexNibble(ch: number): number {
  if (ch >= 48 && ch <= 57) return ch - 48;
  if (ch >= 97 && ch <= 102) return ch - 87;
  if (ch >= 65 && ch <= 70) return ch - 55;
  return -1;
}

function readPctByte(raw: string, pos: number, limit: number): number {
  if (pos + 2 >= limit || raw.charCodeAt(pos) !== 37 /* % */) return -1;
  const hi = hexNibble(raw.charCodeAt(pos + 1));
  if (hi === -1) return -1;
  const lo = hexNibble(raw.charCodeAt(pos + 2));
  if (lo === -1) return -1;
  return (hi << 4) | lo;
}

function startsWithAsciiCI(
  raw: string,
  pos: number,
  lowerLiteral: string,
  limit = raw.length,
): boolean {
  if (pos + lowerLiteral.length > limit) return false;
  for (let k = 0; k < lowerLiteral.length; k += 1) {
    let c = raw.charCodeAt(pos + k);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== lowerLiteral.charCodeAt(k)) return false;
  }
  return true;
}

/**
 * Zero-allocation unified XML/URL-encoded token reader.
 * Returns packed `(step << 16) | charCode`, decoding raw chars, `+` -> space (32),
 * and single-level ASCII `%HH` escapes (`0x09..0x0d` and `0x20..0x7e`).
 */
function readXmlTok(raw: string, pos: number, limit: number): number {
  const ch = raw.charCodeAt(pos);
  if (ch === 43 /* + */) return (1 << 16) | 32;
  if (ch === 37 /* % */) {
    const b = readPctByte(raw, pos, limit);
    if ((b >= 9 && b <= 13) || (b >= 32 && b <= 126)) {
      return (3 << 16) | (b === 43 /* + */ ? 32 : b);
    }
  }
  return (1 << 16) | ch;
}

function matchTokLiteralCI(
  raw: string,
  pos: number,
  limit: number,
  lowerLiteral: string,
): number {
  let p = pos;
  for (let k = 0; k < lowerLiteral.length; k += 1) {
    if (p >= limit) return -1;
    const tok = readXmlTok(raw, p, limit);
    let ch = tok & 0xffff;
    if (ch >= 65 && ch <= 90) ch += 32;
    if (ch !== lowerLiteral.charCodeAt(k)) return -1;
    p += tok >>> 16;
  }
  return p;
}

function skipWsBomAndPctWs(raw: string, pos: number, limit = raw.length): number {
  let i = pos;
  while (i < limit) {
    const ch = raw.charCodeAt(i);
    if (isAsciiWs(ch) || ch === 43 /* + */ || ch === 0xfeff) {
      i += 1;
      continue;
    }
    if (ch === 37 /* % */) {
      const b = readPctByte(raw, i, limit);
      if (isAsciiWs(b) || b === 43 /* + */) {
        i += 3;
        continue;
      }
      if (b === 0xef && startsWithAsciiCI(raw, i, "%ef%bb%bf", limit)) {
        i += 9;
        continue;
      }
    }
    break;
  }
  return i;
}

function matchesUnifiedSvgOpenAt(raw: string, pos: number, limit: number): boolean {
  const after = matchTokLiteralCI(raw, pos, limit, "<svg");
  if (after === -1) return false;
  if (after >= limit) return true;
  const next = readXmlTok(raw, after, limit) & 0xffff;
  return isAsciiWs(next) || next === 62 /* > */ || next === 47 /* / */;
}

function matchesUnifiedXmlPiAt(raw: string, pos: number, limit: number): boolean {
  return matchTokLiteralCI(raw, pos, limit, "<?") !== -1;
}

function matchesUnifiedXmlSvgStartAt(raw: string, pos: number, limit: number): boolean {
  if (matchesUnifiedXmlPiAt(raw, pos, limit)) return true;
  if (matchTokLiteralCI(raw, pos, limit, "<!--") !== -1) return true;
  if (matchTokLiteralCI(raw, pos, limit, "<![cdata[") !== -1) return true;
  const dtAfter = matchTokLiteralCI(raw, pos, limit, "<!doctype");
  if (dtAfter !== -1) {
    if (dtAfter >= limit) return true;
    const next = readXmlTok(raw, dtAfter, limit) & 0xffff;
    if (isAsciiWs(next) || next === 62 /* > */ || next === 91 /* [ */) return true;
  }
  return matchesUnifiedSvgOpenAt(raw, pos, limit);
}

function findUnifiedCommentClose(
  raw: string,
  pos: number,
  limit: number,
): { found: boolean; end: number } {
  let i = pos;
  while (i < limit) {
    const tok = readXmlTok(raw, i, limit);
    const step = tok >>> 16;
    if ((tok & 0xffff) === 45 /* - */) {
      const end = matchTokLiteralCI(raw, i + step, limit, "->");
      if (end !== -1) return { found: true, end };
    }
    i += step;
  }
  return { found: false, end: limit };
}

function findUnifiedCdataClose(
  raw: string,
  pos: number,
  limit: number,
): { found: boolean; end: number } {
  let i = pos;
  while (i < limit) {
    const tok = readXmlTok(raw, i, limit);
    const step = tok >>> 16;
    if ((tok & 0xffff) === 93 /* ] */) {
      const end = matchTokLiteralCI(raw, i + step, limit, "]>");
      if (end !== -1) return { found: true, end };
    }
    i += step;
  }
  return { found: false, end: limit };
}

function findUnifiedPiClose(
  raw: string,
  pos: number,
  limit: number,
): { found: boolean; end: number } {
  let i = pos;
  while (i < limit) {
    const tok = readXmlTok(raw, i, limit);
    const step = tok >>> 16;
    if ((tok & 0xffff) === 63 /* ? */) {
      const end = matchTokLiteralCI(raw, i + step, limit, ">");
      if (end !== -1) return { found: true, end };
    }
    i += step;
  }
  return { found: false, end: limit };
}

function scanUnifiedDoctypeEnd(
  raw: string,
  pos: number,
  limit: number,
): { closed: boolean; end: number } {
  let quoteTok = 0;
  let bracketDepth = 0;
  let i = pos;
  while (i < limit) {
    const tok = readXmlTok(raw, i, limit);
    const step = tok >>> 16;
    const ch = tok & 0xffff;
    if (quoteTok !== 0) {
      if (tok === quoteTok) quoteTok = 0;
      i += step;
      continue;
    }
    if (bracketDepth > 0 && ch === 60 /* < */) {
      const commentAfter = matchTokLiteralCI(raw, i, limit, "<!--");
      if (commentAfter !== -1) {
        const close = findUnifiedCommentClose(raw, commentAfter, limit);
        if (!close.found) return { closed: false, end: limit };
        i = close.end;
        continue;
      }
      const piAfter = matchTokLiteralCI(raw, i, limit, "<?");
      if (piAfter !== -1) {
        const close = findUnifiedPiClose(raw, piAfter, limit);
        if (!close.found) return { closed: false, end: limit };
        i = close.end;
        continue;
      }
    }
    if (ch === 34 /* " */ || ch === 39 /* ' */) {
      quoteTok = tok;
    } else if (ch === 91 /* [ */) {
      bracketDepth += 1;
    } else if (ch === 93 /* ] */ && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === 62 /* > */ && bracketDepth === 0) {
      return { closed: true, end: i + step };
    }
    i += step;
  }
  return { closed: false, end: limit };
}

function scanUnifiedTagEnd(
  raw: string,
  pos: number,
  limit: number,
): { closed: boolean; selfClosing: boolean; abortedAtLt: boolean; end: number } {
  let quoteTok = 0;
  let prevTokWasSlash = false;
  let i = pos;
  while (i < limit) {
    const tok = readXmlTok(raw, i, limit);
    const step = tok >>> 16;
    const ch = tok & 0xffff;
    if (quoteTok !== 0) {
      if (tok === quoteTok) quoteTok = 0;
      i += step;
      continue;
    }
    if (ch === 34 /* " */ || ch === 39 /* ' */) {
      quoteTok = tok;
      prevTokWasSlash = false;
    } else if (ch === 62 /* > */) {
      return {
        closed: true,
        selfClosing: prevTokWasSlash,
        abortedAtLt: false,
        end: i + step,
      };
    } else if (ch === 60 /* < */) {
      return {
        closed: false,
        selfClosing: false,
        abortedAtLt: true,
        end: i,
      };
    } else if (ch === 47 /* / */) {
      prevTokWasSlash = true;
    } else {
      prevTokWasSlash = false;
    }
    i += step;
  }
  return { closed: false, selfClosing: false, abortedAtLt: false, end: limit };
}

function scanUnifiedRawCloseTag(
  raw: string,
  pos: number,
  limit: number,
  tagNameLower: "script" | "style",
): number {
  const closePrefix = `</${tagNameLower}`;
  let i = pos;
  while (i < limit) {
    const tok = readXmlTok(raw, i, limit);
    const step = tok >>> 16;
    if ((tok & 0xffff) === 60 /* < */) {
      const afterName = matchTokLiteralCI(raw, i, limit, closePrefix);
      if (afterName !== -1) {
        let j = afterName;
        while (j < limit) {
          const wt = readXmlTok(raw, j, limit);
          const wc = wt & 0xffff;
          const ws = wt >>> 16;
          if (isAsciiWs(wc)) {
            j += ws;
            continue;
          }
          if (wc === 62 /* > */) return j + ws;
          break;
        }
      }
    }
    i += step;
  }
  return -1;
}

function readUnifiedTagName(
  raw: string,
  start: number,
  limit: number,
): { valid: boolean; lower: string; end: number } {
  if (start >= limit) return { valid: false, lower: "", end: start };
  const firstTok = readXmlTok(raw, start, limit);
  const firstCh = firstTok & 0xffff;
  if (!isTagNameStart(firstCh)) return { valid: false, lower: "", end: start };
  let p = start + (firstTok >>> 16);
  let hasPct = (firstTok >>> 16) > 1;
  let decodedLen = 1;
  while (p < limit) {
    const tok = readXmlTok(raw, p, limit);
    const ch = tok & 0xffff;
    if (!isTagNameChar(ch)) break;
    if ((tok >>> 16) > 1) hasPct = true;
    decodedLen += 1;
    p += tok >>> 16;
  }
  if (decodedLen <= 64 && !hasPct) {
    return {
      valid: true,
      lower: raw.slice(start, p).toLowerCase(),
      end: p,
    };
  }

  let prefix = "";
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let count = 0;
  let q = start;
  while (q < p) {
    const tok = readXmlTok(raw, q, p);
    let ch = tok & 0xffff;
    if (ch >= 65 && ch <= 90) ch += 32;
    if (count < 64) {
      prefix += String.fromCharCode(ch);
    }
    if (decodedLen > 64) {
      h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0;
      h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
      h2 = (Math.imul(h2, 0xc2b2ae35) + 0x27d4eb2f) >>> 0;
    }
    count += 1;
    q += tok >>> 16;
  }
  if (count <= 64) {
    return {
      valid: true,
      lower: prefix,
      end: p,
    };
  }
  return {
    valid: true,
    lower: `${prefix}#${h1.toString(16)}_${h2.toString(16)}_${count.toString(16)}`,
    end: p,
  };
}

/**
 * Parses `data:image/<subtype>(;param[=val])*,` starting at `start` (`data:image/`).
 * Returns:
 * - `>= 0`: index of the separating `,`
 * - `-1`: malformed header (caller may advance past `data:image/` and continue)
 * - `-2`: unclosed quoted parameter reached `limit` with zero commas remaining
 */
function findDataImageCommaIndex(raw: string, start: number, limit: number): number {
  let i = start + 11; // after "data:image/"
  const subtypeStart = i;
  while (i < limit && isSubtypeChar(raw.charCodeAt(i))) i += 1;
  if (i === subtypeStart) return -1;

  while (i < limit) {
    const wsBefore = skipWs(raw, i, limit);
    if (wsBefore >= limit || raw.charCodeAt(wsBefore) !== 59 /* ; */) {
      i = wsBefore;
      break;
    }
    let j = skipWs(raw, wsBefore + 1, limit);
    if (j < limit && (raw.charCodeAt(j) === 44 /* , */ || raw.charCodeAt(j) === 59 /* ; */)) {
      i = j;
      continue;
    }
    const nameStart = j;
    while (j < limit && isParamTokenChar(raw.charCodeAt(j))) j += 1;
    if (j === nameStart) break;
    j = skipWs(raw, j, limit);
    if (j < limit && raw.charCodeAt(j) === 61 /* = */) {
      j = skipWs(raw, j + 1, limit);
      const quoteChar = j < limit ? raw.charCodeAt(j) : 0;
      if (quoteChar === 34 /* " */ || quoteChar === 39 /* ' */) {
        let q = j + 1;
        let closed = false;
        let firstUnquotedComma = -1;
        while (q < limit) {
          const qc = raw.charCodeAt(q);
          if (qc === 92 /* \ */) {
            q += 2;
            continue;
          }
          if (qc === quoteChar) {
            closed = true;
            q += 1;
            break;
          }
          if (qc === 44 /* , */ && firstUnquotedComma === -1) {
            firstUnquotedComma = q;
          }
          q += 1;
        }
        if (closed) {
          i = q;
          continue;
        }
        if (firstUnquotedComma !== -1) {
          i = firstUnquotedComma;
          break;
        }
        return -2;
      }
      const valStart = j;
      while (j < limit && isParamTokenChar(raw.charCodeAt(j))) j += 1;
      if (j === valStart) break;
    }
    i = j;
  }

  return i < limit && raw.charCodeAt(i) === 44 /* , */ ? i : -1;
}

function isNonSvgClosingTagAt(raw: string, pos: number, limit: number): boolean {
  if (pos >= limit) return false;
  const ltTok = readXmlTok(raw, pos, limit);
  if ((ltTok & 0xffff) !== 60 /* < */) return false;
  const afterLt = pos + (ltTok >>> 16);
  if (afterLt >= limit) return false;
  const slashTok = readXmlTok(raw, afterLt, limit);
  if ((slashTok & 0xffff) !== 47 /* / */) return false;
  const closeName = readUnifiedTagName(raw, afterLt + (slashTok >>> 16), limit);
  if (!closeName.valid || closeName.lower === "svg") return false;
  const afterWs = skipWsBomAndPctWs(raw, closeName.end, limit);
  return afterWs < limit && (readXmlTok(raw, afterWs, limit) & 0xffff) === 62 /* > */;
}

function scanUnifiedXmlPreamble(
  raw: string,
  wsEnd: number,
  n: number,
): { cur: number; preambleEnd: number; unclosedPreamble: boolean } {
  let cur = wsEnd;
  let preambleEnd = -1;
  while (cur < n) {
    const nextCur = skipWsBomAndPctWs(raw, cur, n);
    if (nextCur > cur) {
      if (matchesUnifiedXmlSvgStartAt(raw, nextCur, n)) {
        cur = nextCur;
      } else {
        break;
      }
    }
    if (cur >= n) break;

    const piAfter = matchTokLiteralCI(raw, cur, n, "<?");
    if (piAfter !== -1) {
      const close = findUnifiedPiClose(raw, piAfter, n);
      if (!close.found) return { cur: n, preambleEnd: n, unclosedPreamble: true };
      cur = close.end;
      preambleEnd = cur;
      continue;
    }
    const commentAfter = matchTokLiteralCI(raw, cur, n, "<!--");
    if (commentAfter !== -1) {
      const close = findUnifiedCommentClose(raw, commentAfter, n);
      if (!close.found) return { cur: n, preambleEnd: n, unclosedPreamble: true };
      cur = close.end;
      preambleEnd = cur;
      continue;
    }
    const cdataAfter = matchTokLiteralCI(raw, cur, n, "<![cdata[");
    if (cdataAfter !== -1) {
      const close = findUnifiedCdataClose(raw, cdataAfter, n);
      if (!close.found) return { cur: n, preambleEnd: n, unclosedPreamble: true };
      cur = close.end;
      preambleEnd = cur;
      continue;
    }
    const dtAfter = matchTokLiteralCI(raw, cur, n, "<!doctype");
    if (dtAfter !== -1) {
      const next = dtAfter >= n ? 62 : (readXmlTok(raw, dtAfter, n) & 0xffff);
      if (isAsciiWs(next) || next === 62 /* > */ || next === 91 /* [ */) {
        const dt = scanUnifiedDoctypeEnd(raw, dtAfter, n);
        if (!dt.closed) return { cur: n, preambleEnd: n, unclosedPreamble: true };
        cur = dt.end;
        preambleEnd = cur;
        continue;
      }
    }
    break;
  }
  return { cur, preambleEnd, unclosedPreamble: false };
}

function scanUnifiedSvgPayloadEnd(raw: string, wsEnd: number, n: number): number {
  const pre = scanUnifiedXmlPreamble(raw, wsEnd, n);
  if (pre.unclosedPreamble) return n;

  let startPos = pre.cur;
  let initialMarkupEnd = pre.cur;
  let startedWithNonSvgTag = false;
  if (pre.cur >= n || !matchesUnifiedSvgOpenAt(raw, pre.cur, n)) {
    const afterPreWs = pre.preambleEnd !== -1 ? skipWsBomAndPctWs(raw, pre.cur, n) : pre.cur;
    if (
      pre.preambleEnd !== -1 &&
      afterPreWs < n &&
      (readXmlTok(raw, afterPreWs, n) & 0xffff) === 60 /* < */ &&
      !isNonSvgClosingTagAt(raw, afterPreWs, n)
    ) {
      startPos = afterPreWs;
      initialMarkupEnd = pre.preambleEnd;
      startedWithNonSvgTag = true;
    } else {
      return pre.preambleEnd !== -1 ? pre.preambleEnd : wsEnd;
    }
  }

  let depth = 0;
  let seenSvgOpen = false;
  let sawNonSvgOpen = false;
  let p = startPos;
  let firstOpenTagEnd = -1;
  let lastMarkupEnd = initialMarkupEnd;
  const openCounts = new Map<string, number>();
  let untrackedOpenDepth = 0;

  let firstDataImagePos = -1;
  let firstDataImageFallback = -1;
  let innerUriStartsSvg = false;
  let innerSvgDepth = 0;
  let innerUriEnteredSvg = false;
  let innerUriClosed = false;
  let markupAfterInnerUriClosed = false;

  while (p < n) {
    let ltTokLen = 0;
    while (p < n) {
      const ch = raw.charCodeAt(p);
      if (ch === 60 /* < */) {
        ltTokLen = 1;
        break;
      }
      if (ch === 37 /* % */ && readPctByte(raw, p, n) === 60 /* < */) {
        ltTokLen = 3;
        break;
      }
      if (
        (depth > 0 || startedWithNonSvgTag) &&
        (ch === 100 || ch === 68) &&
        startsWithAsciiCI(raw, p, "data:image/", n)
      ) {
        const comma = findDataImageCommaIndex(raw, p, n);
        if (firstDataImagePos === -1) {
          firstDataImagePos = p;
          firstDataImageFallback = lastMarkupEnd;
          if (comma >= 0) {
            const innerStart = skipWsBomAndPctWs(raw, comma + 1, n);
            const innerPre = scanUnifiedXmlPreamble(raw, innerStart, n);
            if (innerPre.unclosedPreamble) return n;
            if (innerPre.cur < n && matchesUnifiedSvgOpenAt(raw, innerPre.cur, n)) {
              innerUriStartsSvg = true;
              p = innerPre.cur;
              continue;
            }
          }
        }
        if (comma >= 0) {
          p = comma + 1;
          continue;
        }
        if (comma === -1) {
          p += 11;
          continue;
        }
      }
      p += 1;
    }
    if (p >= n) break;

    const commentAfter = matchTokLiteralCI(raw, p, n, "<!--");
    if (commentAfter !== -1) {
      const close = findUnifiedCommentClose(raw, commentAfter, n);
      if (!close.found) return n;
      p = close.end;
      lastMarkupEnd = p;
      if (innerUriClosed) markupAfterInnerUriClosed = true;
      continue;
    }
    const cdataAfter = matchTokLiteralCI(raw, p, n, "<![cdata[");
    if (cdataAfter !== -1) {
      const close = findUnifiedCdataClose(raw, cdataAfter, n);
      if (!close.found) return n;
      p = close.end;
      lastMarkupEnd = p;
      if (innerUriClosed) markupAfterInnerUriClosed = true;
      continue;
    }
    const piAfter = matchTokLiteralCI(raw, p, n, "<?");
    if (piAfter !== -1) {
      const close = findUnifiedPiClose(raw, piAfter, n);
      if (!close.found) return n;
      p = close.end;
      lastMarkupEnd = p;
      if (innerUriClosed) markupAfterInnerUriClosed = true;
      continue;
    }
    const dtAfter = matchTokLiteralCI(raw, p, n, "<!doctype");
    if (dtAfter !== -1) {
      const dt = scanUnifiedDoctypeEnd(raw, dtAfter, n);
      if (!dt.closed) return n;
      p = dt.end;
      lastMarkupEnd = p;
      if (innerUriClosed) markupAfterInnerUriClosed = true;
      continue;
    }

    const afterLt = p + ltTokLen;
    if (afterLt < n) {
      const slashTok = readXmlTok(raw, afterLt, n);
      if ((slashTok & 0xffff) === 47 /* / */) {
        const nameStart = afterLt + (slashTok >>> 16);
        const nameInfo = readUnifiedTagName(raw, nameStart, n);
        if (!nameInfo.valid) {
          p = afterLt;
          continue;
        }
        const tag = scanUnifiedTagEnd(raw, nameInfo.end, n);
        if (tag.abortedAtLt) {
          p = tag.end;
          continue;
        }
        if (!tag.closed) return n;

        if (nameInfo.lower === "svg") {
          lastMarkupEnd = tag.end;
          if (depth > 0) {
            depth -= 1;
            if (
              depth === 0 &&
              (!startedWithNonSvgTag || (openCounts.size === 0 && untrackedOpenDepth === 0))
            ) {
              return tag.end;
            }
            if (firstDataImagePos !== -1 && innerUriStartsSvg && innerUriEnteredSvg && !innerUriClosed) {
              innerSvgDepth -= 1;
              if (innerSvgDepth <= 0) innerUriClosed = true;
            } else if (innerUriClosed) {
              markupAfterInnerUriClosed = true;
            }
          } else if (innerUriClosed) {
            markupAfterInnerUriClosed = true;
          }
          p = tag.end;
          continue;
        }

        const count = openCounts.get(nameInfo.lower) ?? 0;
        if (count > 0) {
          if (count === 1) openCounts.delete(nameInfo.lower);
          else openCounts.set(nameInfo.lower, count - 1);
          lastMarkupEnd = tag.end;
          if (innerUriClosed) markupAfterInnerUriClosed = true;
          if (
            startedWithNonSvgTag &&
            seenSvgOpen &&
            depth === 0 &&
            openCounts.size === 0 &&
            untrackedOpenDepth === 0 &&
            firstOpenTagEnd !== -1
          ) {
            return tag.end;
          }
        }
        p = tag.end;
        continue;
      }
    }

    const nameInfo = readUnifiedTagName(raw, afterLt, n);
    if (nameInfo.valid) {
      const tag = scanUnifiedTagEnd(raw, nameInfo.end, n);
      if (tag.abortedAtLt) {
        p = tag.end;
        continue;
      }
      if (!tag.closed) return n;

      if (nameInfo.lower === "svg") {
        seenSvgOpen = true;
        if (firstOpenTagEnd === -1) firstOpenTagEnd = tag.end;
        lastMarkupEnd = tag.end;
        if (!tag.selfClosing) {
          depth += 1;
          if (firstDataImagePos !== -1 && innerUriStartsSvg && !innerUriClosed) {
            innerUriEnteredSvg = true;
            innerSvgDepth += 1;
          } else if (innerUriClosed) {
            markupAfterInnerUriClosed = true;
          }
        } else {
          if (
            depth === 0 &&
            (!startedWithNonSvgTag || (openCounts.size === 0 && untrackedOpenDepth === 0))
          ) {
            return tag.end;
          }
          if (firstDataImagePos !== -1 && innerUriStartsSvg && !innerUriEnteredSvg && !innerUriClosed) {
            innerUriEnteredSvg = true;
            innerUriClosed = true;
          } else if (innerUriClosed) {
            markupAfterInnerUriClosed = true;
          }
        }
        p = tag.end;
        continue;
      }

      sawNonSvgOpen = true;
      lastMarkupEnd = tag.end;
      if (innerUriClosed) markupAfterInnerUriClosed = true;
      if (!tag.selfClosing) {
        if (nameInfo.lower === "script" || nameInfo.lower === "style") {
          const endIdx = scanUnifiedRawCloseTag(raw, tag.end, n, nameInfo.lower);
          if (endIdx === -1) return n;
          p = endIdx;
          lastMarkupEnd = endIdx;
          continue;
        }
        if (nameInfo.lower.length > 0) {
          const prevCount = openCounts.get(nameInfo.lower) ?? 0;
          if (prevCount > 0 || openCounts.size < 4096) {
            openCounts.set(nameInfo.lower, prevCount + 1);
          } else {
            untrackedOpenDepth += 1;
          }
        }
      }
      p = tag.end;
      continue;
    }

    p = afterLt;
  }

  if (firstOpenTagEnd === -1) {
    if (
      startedWithNonSvgTag &&
      sawNonSvgOpen &&
      !seenSvgOpen &&
      openCounts.size === 0 &&
      untrackedOpenDepth === 0
    ) {
      return lastMarkupEnd;
    }
    return n;
  }
  if (untrackedOpenDepth > 0) {
    return n;
  }
  if (
    firstDataImagePos !== -1 &&
    (lastMarkupEnd === firstDataImageFallback ||
      (innerUriStartsSvg && innerUriClosed && !markupAfterInnerUriClosed))
  ) {
    return firstDataImageFallback;
  }
  return lastMarkupEnd;
}

/**
 * Deterministic O(n) character/token scanner that redacts base64, non-base64,
 * RFC 2045 parameterized, BOM-prefixed, comma-whitespace, XML-prolog/comment/CDATA/script,
 * nested `<svg>`, URL-encoded/mixed SVG, and unclosed `<svg><g ...>` `data:image/` payloads
 * to `[redacted-image]`.
 */
export function redactDataImageUris(raw: string): string {
  const n = raw.length;
  const finder = new RegExp(DATA_IMAGE_PREFIX_RE.source, "gi");
  let match = finder.exec(raw);
  if (!match) return raw;

  let out = "";
  let cursor = 0;

  while (match) {
    const start = match.index;
    if (start < cursor) {
      match = finder.exec(raw);
      continue;
    }
    const commaIdx = findDataImageCommaIndex(raw, start, n);
    if (commaIdx === -2) {
      out += raw.slice(cursor);
      return out;
    }
    if (commaIdx === -1) {
      const failAdvance = start + 11;
      out += raw.slice(cursor, failAdvance);
      cursor = failAdvance;
      finder.lastIndex = cursor;
      match = finder.exec(raw);
      continue;
    }

    const afterComma = commaIdx + 1;
    const wsOrPctEnd = skipWsBomAndPctWs(raw, afterComma, n);

    let end: number;
    if (matchesUnifiedXmlSvgStartAt(raw, wsOrPctEnd, n)) {
      end = scanUnifiedSvgPayloadEnd(raw, wsOrPctEnd, n);
    } else {
      const tokenStart = afterComma;
      end = tokenStart;
      let parenDepth = 0;
      while (end < n) {
        const ch = raw.charCodeAt(end);
        if (isTokenStopChar(ch)) break;
        if (ch === 40 /* ( */) {
          parenDepth += 1;
          end += 1;
          continue;
        }
        if (ch === 41 /* ) */) {
          if (parenDepth === 0) break;
          parenDepth -= 1;
          end += 1;
          continue;
        }
        if (
          end > tokenStart &&
          (ch === 100 || ch === 68) &&
          startsWithAsciiCI(raw, end, "data:image/", n)
        ) {
          break;
        }
        end += 1;
      }
    }

    out += raw.slice(cursor, start) + "[redacted-image]";
    cursor = end;
    finder.lastIndex = cursor;
    match = finder.exec(raw);
  }

  out += raw.slice(cursor);
  return out;
}

function scrubHandoffString(raw: string): string {
  const noImages = redactDataImageUris(raw);
  // Normalize Bearer/Basic/token prefixes first, then preserve [redacted-secret] markers
  // expected by PeerStateSyncEngine.exportSanitizedHandoff, then apply full withoutSecrets()
  // and scrubCredentialTokens() so PEM private keys, AWS keys, and tokens never escape.
  const bearerRedacted = noImages.replace(
    /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    "$1 [hidden]",
  );
  const apiTokenRedacted = bearerRedacted
    .replace(/\bsk-(?:live-|proj-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted-secret]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[redacted-secret]")
    .replace(/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{16,}\b/g, "[redacted-secret]");
  return scrubCredentialTokens(withoutSecrets(apiTokenRedacted));
}

/** Scrubs arbitrary handoff prose, titles, or mirrored thread text through image + secret + credential scrubbers. */
export function scrubHandoffText(raw: string): string {
  return scrubHandoffString(raw);
}

function scrubHandoffValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return scrubHandoffString(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return [];
    seen.add(value);
    return value.map((item) => scrubHandoffValue(item, seen));
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return {};
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_HANDOFF_KEYS.has(k)) continue;
      out[k] = scrubHandoffValue(v, seen);
    }
    return out;
  }
  return value;
}

/**
 * Strips any screen captures, desktop notification payloads, secrets, or local chat dumps from
 * cross-device handoff state to preserve Spec §4.4 per-device privacy boundaries.
 */
export function sanitizeHandoff(input: Record<string, unknown>): {
  summary: string;
  missionId?: string;
} {
  const safe = scrubHandoffValue(input) as Record<string, unknown>;
  const rawSummary = typeof safe["summary"] === "string" ? safe["summary"] : "";
  const cleanedSummary = withoutSecrets(rawSummary).trim().slice(0, 1200);
  const rawMission =
    typeof safe["missionId"] === "string" ? withoutSecrets(safe["missionId"]).trim() : "";
  return {
    summary: cleanedSummary,
    ...(rawMission ? { missionId: rawMission } : {}),
  };
}

/**
 * Coordinates single-use session handoffs and away-mode mission approval escalation
 * across desktop, paired Android station, and KDE Connect while keeping sensitive prompts
 * locked to the physical PC.
 */
export class SessionContinuityManager {
  enabled: boolean;
  private readonly now: () => number;
  private readonly tickets = new Map<string, HandoffTicket>();
  private readonly offerStationApproval?: (card: ApprovalCard) => void;
  private readonly pingPhone?: (text: string) => Promise<void> | void;

  constructor(options?: {
    enabled?: boolean;
    now?: () => number;
    offerStationApproval?: (card: ApprovalCard) => void;
    pingPhone?: (text: string) => Promise<void> | void;
  }) {
    this.enabled = options?.enabled ?? false;
    this.now = options?.now ?? (() => Date.now());
    this.offerStationApproval = options?.offerStationApproval;
    this.pingPhone = options?.pingPhone;
  }

  createHandoff(input: {
    from: "desktop" | "mobile";
    to: "desktop" | "mobile";
    summary: string;
    title?: string;
    missionId?: string;
    missionTitle?: string;
    pinnedMission?: { id?: string; title?: string } | null;
    sessionReadLocalOnly?: boolean;
    tainted?: boolean;
    readOutsideText?: boolean;
    visualTaint?: boolean;
    mcpTaint?: boolean;
    taintReasons?: readonly string[];
    allowMinimalPinnedMissionOnly?: boolean;
    [extra: string]: unknown;
  }): HandoffTicket {
    if (!this.enabled) {
      throw new Error("Cross-device session continuity is switched off.");
    }
    if (input.from === input.to) {
      throw new Error("Handoff source and destination endpoints must differ.");
    }
    const privacy = evaluateHandoffPrivacy(input);
    const rawPinnedTitle =
      typeof input.missionTitle === "string"
        ? input.missionTitle
        : typeof input.pinnedMission?.title === "string"
          ? input.pinnedMission.title
          : "";
    const safeMissionTitle = rawPinnedTitle ? scrubHandoffString(rawPinnedTitle).trim().slice(0, 140) : "";
    const rawPinnedId =
      typeof input.missionId === "string"
        ? input.missionId
        : typeof input.pinnedMission?.id === "string"
          ? input.pinnedMission.id
          : "";
    const safeMissionId = rawPinnedId ? scrubHandoffString(rawPinnedId).trim().slice(0, 64) : "";

    let safeSummary: string;
    let minimalPinnedOnly = false;
    if (privacy.blocked) {
      if (input.allowMinimalPinnedMissionOnly === true && safeMissionTitle.length > 0) {
        // Explicit minimal pinned-mission-title-only card: NEVER includes tainted/local-only prose.
        safeSummary = `Continue pinned mission: ${safeMissionTitle}`;
        minimalPinnedOnly = true;
      } else {
        throw new HandoffBlockedError(
          "Handoff blocked: session contains local-only or tainted context.",
          privacy.reasons,
        );
      }
    } else {
      const safe = sanitizeHandoff(input);
      safeSummary = safe.summary;
    }

    const safeTitle = minimalPinnedOnly
      ? "Continue with Astra"
      : typeof input.title === "string" && input.title.trim().length > 0
        ? scrubHandoffString(input.title).trim().slice(0, 120)
        : "Continue with Astra";

    const now = this.now();
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(id);
    }
    while (this.tickets.size >= MAX_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest) this.tickets.delete(oldest);
      else break;
    }
    const ticket: HandoffTicket = {
      id: randomBytes(12).toString("base64url"),
      from: input.from,
      to: input.to,
      title: safeTitle,
      summary: safeSummary,
      ...(safeMissionId ? { missionId: safeMissionId } : {}),
      ...(safeMissionTitle ? { missionTitle: safeMissionTitle } : {}),
      ...(minimalPinnedOnly ? { minimalPinnedOnly: true } : {}),
      createdAt: now,
      expiresAt: now + HANDOFF_TTL_MS,
    };
    this.tickets.set(ticket.id, ticket);
    return ticket;
  }

  claimHandoff(ticketId: string, claimingEndpoint: "desktop" | "mobile"): HandoffTicket | null {
    if (!this.enabled) return null;
    const ticket = this.tickets.get(ticketId);
    if (!ticket) return null;
    if (ticket.to !== claimingEndpoint || ticket.expiresAt <= this.now()) {
      if (ticket.expiresAt <= this.now()) this.tickets.delete(ticketId);
      return null;
    }
    // Single-use token: delete immediately on claim.
    this.tickets.delete(ticketId);
    return ticket;
  }

  activeTickets(): HandoffTicket[] {
    const now = this.now();
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(id);
    }
    return [...this.tickets.values()];
  }

  /**
   * Returns minimal safe metadata cards for pending tickets targeting `destination` (newest first),
   * omitting full summaries and thread prose so background pollers cannot leak conversation content.
   */
  peekPending(destination: "desktop" | "mobile" = "mobile"): PendingHandoffCard[] {
    return this.activeTickets()
      .filter((t) => t.to === destination)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => ({
        id: t.id,
        title: t.title ?? "Continue with Astra",
        ...(t.missionTitle ? { missionTitle: t.missionTitle } : {}),
        ...(t.missionId ? { missionId: t.missionId } : {}),
        from: t.from,
        to: t.to,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
      }));
  }

  /**
   * Routes a mission approval card across endpoints. Cards flagged `sensitive: true`
   * NEVER leave the physical PC even when the user is away.
   */
  async routeApproval(
    escalation: EscalationCard,
    presence: PresenceState,
  ): Promise<{ deliveredTo: ("pc" | "phone" | "kde_connect")[] }> {
    const deliveredTo: ("pc" | "phone" | "kde_connect")[] = ["pc"];
    if (escalation.sensitive || !this.enabled || presence !== "away_from_desk") {
      return { deliveredTo };
    }

    const safeTitle = scrubHandoffString(escalation.card.title);
    const safeReason = scrubHandoffString(escalation.card.reason);
    const safeDiff = escalation.diffSummary
      ? scrubHandoffString(escalation.diffSummary).slice(0, 600)
      : undefined;
    const enriched: ApprovalCard = {
      ...escalation.card,
      title: safeTitle,
      reason: safeDiff ? `${safeReason}\n\n${safeDiff}` : safeReason,
    };

    if (this.offerStationApproval) {
      this.offerStationApproval(enriched);
      deliveredTo.push("phone");
    }
    if (this.pingPhone) {
      await this.pingPhone(`Approval needed: ${safeTitle}`);
      deliveredTo.push("kde_connect");
    }
    return { deliveredTo };
  }
}
