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
  readonly leaseLedger: FourDeviceLeaseLedger;
  private readonly now: () => number;
  private readonly tickets = new Map<string, HandoffTicket>();
  private readonly offerStationApproval?: (card: ApprovalCard) => void;
  private readonly pingPhone?: (text: string) => Promise<void> | void;

  constructor(options?: {
    enabled?: boolean;
    now?: () => number;
    leaseLedger?: FourDeviceLeaseLedger;
    stalenessTtlMs?: number;
    leaseTtlMs?: number;
    offerStationApproval?: (card: ApprovalCard) => void;
    pingPhone?: (text: string) => Promise<void> | void;
  }) {
    this.enabled = options?.enabled ?? false;
    this.now = options?.now ?? (() => Date.now());
    this.leaseLedger =
      options?.leaseLedger ??
      new FourDeviceLeaseLedger({
        now: this.now,
        ...(options?.stalenessTtlMs !== undefined ? { stalenessTtlMs: options.stalenessTtlMs } : {}),
        ...(options?.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
      });
    this.offerStationApproval = options?.offerStationApproval;
    this.pingPhone = options?.pingPhone;
  }

  /** Records a 4-device presence heartbeat on the continuity lease ledger. */
  recordPresence(
    heartbeat: Omit<EndpointPresenceHeartbeat, "lastSeenMs"> & { lastSeenMs?: number },
  ): ActiveEndpointResolution {
    return this.leaseLedger.recordPresence(heartbeat);
  }

  /** Issues a single exclusive 4-device notification lease honoring fail-closed privacy rules. */
  issueNotificationLease(input: IssueNotificationLeaseInput): IssueNotificationLeaseResult {
    return this.leaseLedger.issueLease(input);
  }

  /** Dismisses a notification from one endpoint and immediately broadcasts revocation to the other 3. */
  dismissNotification(
    notificationId: string,
    byEndpoint: ContinuityEndpoint,
    nowMs = this.now(),
  ): NotificationDismissalEvent {
    return this.leaseLedger.dismissNotification(notificationId, byEndpoint, nowMs);
  }

  /** Returns the current 4-device continuity presence, lease, and room status snapshot. */
  continuitySnapshot(nowMs = this.now()): FourDeviceContinuitySnapshot {
    return this.leaseLedger.snapshot(nowMs);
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

// ---------------------------------------------------------------------------
// Phase v6.3 Track 2: 4-Endpoint Cross-Device Notification Lease Ledger
// ---------------------------------------------------------------------------

/** All 5 continuity endpoints arbitrated by the v7.4 notification lease ledger (`desktop` / `phone` / `watch` / `room_voice_pe` / `xr_hud`). */
export const CONTINUITY_ENDPOINTS = ["desktop", "phone", "watch", "room_voice_pe", "xr_hud"] as const;
export type ContinuityEndpoint = (typeof CONTINUITY_ENDPOINTS)[number];

/**
 * Canonical presence priority rank (lower wins when multiple endpoints are fresh & eligible):
 *   0: active desktop input
 *   1: unlocked phone
 *   2: worn Android XR glasses HUD (`xr_hud`)
 *   3: wrist-on Wear OS
 *   4: last-heard Wyoming room satellite
 */
export const CONTINUITY_ENDPOINT_PRIORITY: Readonly<Record<ContinuityEndpoint, number>> =
  Object.freeze({
    desktop: 0,
    phone: 1,
    xr_hud: 2,
    watch: 3,
    room_voice_pe: 4,
  });

export const DEFAULT_PRESENCE_STALENESS_TTL_MS = 90_000;
export const DEFAULT_NOTIFICATION_LEASE_TTL_MS = 120_000;
export const DEFAULT_DESKTOP_AWAY_IDLE_SECONDS = 300;
const MAX_ACTIVE_LEASES = 512;
const MAX_DISMISSED_IDS = 2_048;
const MAX_RECENT_DISMISSALS = 64;

export interface EndpointPresenceHeartbeat {
  readonly endpoint: ContinuityEndpoint;
  readonly active: boolean;
  readonly lastSeenMs: number;
  readonly screenLocked?: boolean;
  readonly suspended?: boolean;
  readonly idleSeconds?: number;
  readonly unlocked?: boolean;
  readonly wristOn?: boolean;
  readonly glassesWorn?: boolean;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
}

export interface EndpointPresenceView {
  readonly endpoint: ContinuityEndpoint;
  readonly priorityRank: number;
  readonly active: boolean;
  readonly fresh: boolean;
  readonly eligible: boolean;
  readonly lastSeenMs: number | null;
  readonly ageMs: number | null;
  readonly screenLocked?: boolean;
  readonly suspended?: boolean;
  readonly idleSeconds?: number;
  readonly unlocked?: boolean;
  readonly wristOn?: boolean;
  readonly glassesWorn?: boolean;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly reason: string;
}

export interface ActiveEndpointResolution {
  readonly endpoint: ContinuityEndpoint;
  readonly reason: string;
  readonly heartbeat: EndpointPresenceHeartbeat | null;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly fallbackUsed: boolean;
  readonly epoch: number;
}

export type NotificationLeasePayloadMode = "full" | "card_minimal" | "tone_minimal" | "hud_glance";

export interface NotificationLease {
  readonly leaseId: string;
  readonly notificationId: string;
  readonly targetEndpoint: ContinuityEndpoint;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly epoch: number;
  readonly privacyConstrainedToDesktop: boolean;
  readonly privacyReasons: readonly string[];
  readonly payloadMode: NotificationLeasePayloadMode;
  readonly roomId?: string;
  readonly satelliteId?: string;
  readonly deviceId?: string;
  readonly dismissed: boolean;
  readonly dismissedBy?: ContinuityEndpoint;
  readonly dismissedAtMs?: number;
}

export interface EndpointNotificationPayload {
  readonly notificationId: string;
  readonly leaseId: string;
  readonly targetEndpoint: ContinuityEndpoint;
  readonly payloadMode: NotificationLeasePayloadMode;
  readonly urgency: "critical" | "timely" | "digestible";
  readonly category: string;
  readonly epoch: number;
  readonly title: string;
  /** Omitted on `"watch"` and `"room_voice_pe"` so raw prose/secrets never leave desktop/phone. */
  readonly body?: string;
  readonly proseOmitted: boolean;
  readonly hapticPattern?: "tap" | "urgent";
  readonly tone?: "chime_soft" | "chime_urgent" | "chime_clear";
  readonly shortCue?: string;
  readonly roomId?: string;
  readonly satelliteId?: string;
}

export interface NotificationDismissalEvent {
  readonly type: "notification_dismissed";
  readonly notificationId: string;
  readonly leaseId: string | null;
  readonly dismissedBy: ContinuityEndpoint;
  readonly targetEndpoints: readonly ContinuityEndpoint[];
  readonly epoch: number;
  readonly dismissedAtMs: number;
}

export type NotificationLeaseEvent =
  | {
      readonly type: "lease_issued";
      readonly lease: NotificationLease;
      readonly payload: EndpointNotificationPayload;
    }
  | {
      readonly type: "lease_revoked";
      readonly notificationId: string;
      readonly leaseId: string;
      readonly endpoint: ContinuityEndpoint;
      readonly reason: string;
      readonly epoch: number;
      readonly atMs: number;
    }
  | NotificationDismissalEvent
  | {
      readonly type: "presence_changed";
      readonly activeEndpoint: ContinuityEndpoint;
      readonly previousEndpoint: ContinuityEndpoint | null;
      readonly epoch: number;
      readonly atMs: number;
    };

export interface IssueNotificationLeaseInput {
  readonly notificationId: string;
  readonly category: string;
  readonly urgency: "critical" | "timely" | "digestible";
  readonly title: string;
  readonly body?: string;
  /** Optional privacy/taint descriptor passed through fail-closed `evaluateHandoffPrivacy()`. */
  readonly privacy?: Record<string, unknown>;
  readonly leaseTtlMs?: number;
  readonly nowMs?: number;
}

export interface IssueNotificationLeaseResult {
  readonly ok: boolean;
  readonly delivered: boolean;
  readonly duplicate: boolean;
  readonly dismissed: boolean;
  readonly lease: NotificationLease | null;
  readonly payload: EndpointNotificationPayload | null;
  readonly reason: string;
}

export interface FourDeviceContinuitySnapshot {
  readonly activeEndpoint: ContinuityEndpoint;
  readonly activeReason: string;
  readonly epoch: number;
  readonly stalenessTtlMs: number;
  readonly leaseTtlMs: number;
  readonly activeRoom: {
    readonly roomId: string;
    readonly satelliteId: string;
    readonly lastSeenMs: number;
    readonly fresh: boolean;
  } | null;
  readonly endpoints: readonly EndpointPresenceView[];
  readonly activeLeases: readonly NotificationLease[];
  readonly dismissedCount: number;
  readonly recentDismissals: readonly NotificationDismissalEvent[];
}

export interface FourDeviceLeaseLedgerOptions {
  readonly stalenessTtlMs?: number;
  readonly leaseTtlMs?: number;
  readonly desktopAwayIdleSeconds?: number;
  readonly now?: () => number;
}

/** Validates whether an arbitrary value is one of the 5 canonical `ContinuityEndpoint` IDs. */
export function isContinuityEndpoint(value: unknown): value is ContinuityEndpoint {
  return (
    value === "desktop" ||
    value === "phone" ||
    value === "watch" ||
    value === "room_voice_pe" ||
    value === "xr_hud"
  );
}

/** Closed-enum non-prose card/chime labels safe for `"watch"` and `"room_voice_pe"`. */
const MINIMAL_CATEGORY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  approval: "Approval needed",
  mission_approval: "Approval needed",
  mission: "Mission update",
  build_result: "Build update",
  build: "Build update",
  timer: "Timer ready",
  alarm: "Alarm ready",
  reminder: "Reminder",
  agenda: "Upcoming event",
  calendar: "Upcoming event",
  routine: "Routine check-in",
  room: "Room alert",
  handoff: "Continue on PC",
  security: "Check desktop",
  system: "Status update",
});

/**
 * Produces a strictly non-prose minimal card label / room cue for `"watch"` and `"room_voice_pe"`.
 * Never echoes raw chat prose, secrets, tokens, URLs, or local filesystem paths.
 */
export function resolveMinimalNonProseLabel(
  category: string,
  urgency: "critical" | "timely" | "digestible",
): string {
  const cleanKey = category
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .slice(0, 32);
  const mapped = MINIMAL_CATEGORY_LABELS[cleanKey];
  if (mapped) return mapped;
  return urgency === "critical" ? "Urgent alert" : "Attention needed";
}

function buildEndpointNotificationPayload(
  lease: NotificationLease,
  input: IssueNotificationLeaseInput,
): EndpointNotificationPayload {
  const safeCategory =
    input.category
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_:-]+/g, "_")
      .slice(0, 40) || "general";

  if (lease.targetEndpoint === "watch") {
    const label = resolveMinimalNonProseLabel(safeCategory, input.urgency);
    return {
      notificationId: lease.notificationId,
      leaseId: lease.leaseId,
      targetEndpoint: "watch",
      payloadMode: "card_minimal",
      urgency: input.urgency,
      category: safeCategory,
      epoch: lease.epoch,
      title: label,
      proseOmitted: true,
      hapticPattern: input.urgency === "critical" ? "urgent" : "tap",
    };
  }

  if (lease.targetEndpoint === "room_voice_pe") {
    const label = resolveMinimalNonProseLabel(safeCategory, input.urgency);
    return {
      notificationId: lease.notificationId,
      leaseId: lease.leaseId,
      targetEndpoint: "room_voice_pe",
      payloadMode: "tone_minimal",
      urgency: input.urgency,
      category: safeCategory,
      epoch: lease.epoch,
      title: label,
      proseOmitted: true,
      tone: input.urgency === "critical" ? "chime_urgent" : "chime_soft",
      shortCue: label,
      ...(lease.roomId ? { roomId: lease.roomId } : {}),
      ...(lease.satelliteId ? { satelliteId: lease.satelliteId } : {}),
    };
  }

  if (lease.targetEndpoint === "xr_hud") {
    const scrubbedTitle = scrubHandoffString(input.title).trim().slice(0, 120) || "Astra alert";
    const scrubbedBody =
      typeof input.body === "string" && input.body.trim().length > 0
        ? scrubHandoffString(input.body).trim().slice(0, 160)
        : undefined;
    return {
      notificationId: lease.notificationId,
      leaseId: lease.leaseId,
      targetEndpoint: "xr_hud",
      payloadMode: "hud_glance",
      urgency: input.urgency,
      category: safeCategory,
      epoch: lease.epoch,
      title: scrubbedTitle,
      ...(scrubbedBody ? { body: scrubbedBody } : {}),
      proseOmitted: false,
    };
  }

  const scrubbedTitle = scrubHandoffString(input.title).trim().slice(0, 120) || "Astra alert";
  const scrubbedBody =
    typeof input.body === "string" && input.body.trim().length > 0
      ? scrubHandoffString(input.body).trim().slice(0, 600)
      : undefined;

  return {
    notificationId: lease.notificationId,
    leaseId: lease.leaseId,
    targetEndpoint: lease.targetEndpoint,
    payloadMode: "full",
    urgency: input.urgency,
    category: safeCategory,
    epoch: lease.epoch,
    title: scrubbedTitle,
    ...(scrubbedBody ? { body: scrubbedBody } : {}),
    proseOmitted: false,
  };
}

/**
 * 4-Endpoint Cross-Device Notification Lease Ledger (`desktop` / `phone` / `watch` / `room_voice_pe`).
 *
 * Guarantees:
 * - Single exclusive delivery lease per `notificationId` across all 4 endpoints (`0` duplicate alerts).
 * - Presence priority: `active desktop input` -> `unlocked phone` -> `wrist-on Wear OS` -> `last-heard Wyoming room satellite`,
 *   with configurable staleness TTL and deterministic tie-breaking.
 * - Instant cross-device dismissal revocation broadcast to all other connected endpoints (`< 500 ms` SLA).
 * - Fail-closed `evaluateHandoffPrivacy()`: tainted or local-only sessions remain strictly desktop-only;
 *   `"watch"` and `"room_voice_pe"` receive non-prose minimal cards/tones ONLY.
 */
export class FourDeviceLeaseLedger {
  private readonly stalenessTtlMs: number;
  private readonly leaseTtlMs: number;
  private readonly desktopAwayIdleSeconds: number;
  private readonly now: () => number;
  private readonly heartbeats = new Map<ContinuityEndpoint, EndpointPresenceHeartbeat>();
  private readonly roomSatellites = new Map<string, EndpointPresenceHeartbeat>();
  private readonly leases = new Map<string, NotificationLease>();
  private readonly leasePayloads = new Map<string, IssueNotificationLeaseInput>();
  private readonly dismissedIds = new Map<string, number>();
  private readonly recentDismissals: NotificationDismissalEvent[] = [];
  private readonly listeners = new Set<(event: NotificationLeaseEvent) => void>();
  private epoch = 0;
  private lastResolvedEndpoint: ContinuityEndpoint | null = null;

  constructor(options: FourDeviceLeaseLedgerOptions = {}) {
    this.stalenessTtlMs = Math.max(
      1_000,
      Math.trunc(options.stalenessTtlMs ?? DEFAULT_PRESENCE_STALENESS_TTL_MS),
    );
    this.leaseTtlMs = Math.max(
      1_000,
      Math.trunc(options.leaseTtlMs ?? DEFAULT_NOTIFICATION_LEASE_TTL_MS),
    );
    this.desktopAwayIdleSeconds = Math.max(
      10,
      Math.trunc(options.desktopAwayIdleSeconds ?? DEFAULT_DESKTOP_AWAY_IDLE_SECONDS),
    );
    this.now = options.now ?? (() => Date.now());
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  subscribe(listener: (event: NotificationLeaseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: NotificationLeaseEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures so dismissal/lease broadcasts never stall.
      }
    }
  }

  private isFresh(lastSeenMs: number, nowMs: number): boolean {
    const age = nowMs - lastSeenMs;
    return age >= -5_000 && age <= this.stalenessTtlMs;
  }

  private evaluateEndpoint(
    endpoint: ContinuityEndpoint,
    hb: EndpointPresenceHeartbeat | undefined,
    nowMs: number,
  ): EndpointPresenceView {
    const priorityRank = CONTINUITY_ENDPOINT_PRIORITY[endpoint];
    if (!hb) {
      return {
        endpoint,
        priorityRank,
        active: false,
        fresh: false,
        eligible: false,
        lastSeenMs: null,
        ageMs: null,
        reason: "no_heartbeat",
      };
    }
    const ageMs = Math.max(0, nowMs - hb.lastSeenMs);
    const fresh = this.isFresh(hb.lastSeenMs, nowMs);
    let eligible = false;
    let reason: string;

    if (!fresh) {
      reason = "stale_heartbeat";
    } else if (!hb.active) {
      reason = "inactive";
    } else if (endpoint === "desktop") {
      if (hb.suspended === true) {
        reason = "desktop_suspended";
      } else if (hb.screenLocked === true) {
        reason = "desktop_locked";
      } else if ((hb.idleSeconds ?? 0) >= this.desktopAwayIdleSeconds) {
        reason = "desktop_idle_away";
      } else {
        eligible = true;
        reason = "active_desktop_input";
      }
    } else if (endpoint === "phone") {
      if (hb.unlocked !== true) {
        reason = "phone_locked";
      } else {
        eligible = true;
        reason = "unlocked_phone";
      }
    } else if (endpoint === "xr_hud") {
      if (hb.glassesWorn !== true) {
        reason = "xr_glasses_removed";
      } else {
        eligible = true;
        reason = "worn_xr_hud";
      }
    } else if (endpoint === "watch") {
      if (hb.wristOn !== true) {
        reason = "watch_off_wrist";
      } else {
        eligible = true;
        reason = "wrist_on_watch";
      }
    } else {
      eligible = true;
      reason = "last_heard_room_voice_pe";
    }

    return {
      endpoint,
      priorityRank,
      active: hb.active,
      fresh,
      eligible,
      lastSeenMs: hb.lastSeenMs,
      ageMs,
      ...(hb.screenLocked !== undefined ? { screenLocked: hb.screenLocked } : {}),
      ...(hb.suspended !== undefined ? { suspended: hb.suspended } : {}),
      ...(hb.idleSeconds !== undefined ? { idleSeconds: hb.idleSeconds } : {}),
      ...(hb.unlocked !== undefined ? { unlocked: hb.unlocked } : {}),
      ...(hb.wristOn !== undefined ? { wristOn: hb.wristOn } : {}),
      ...(hb.glassesWorn !== undefined ? { glassesWorn: hb.glassesWorn } : {}),
      ...(hb.roomId ? { roomId: hb.roomId } : {}),
      ...(hb.satelliteId ? { satelliteId: hb.satelliteId } : {}),
      ...(hb.deviceId ? { deviceId: hb.deviceId } : {}),
      ...(hb.deviceName ? { deviceName: hb.deviceName } : {}),
      reason,
    };
  }

  private pickFreshestRoomHeartbeat(nowMs: number): EndpointPresenceHeartbeat | undefined {
    const candidates = [...this.roomSatellites.values()];
    if (candidates.length === 0) return this.heartbeats.get("room_voice_pe");
    // Sort: eligible (fresh & active) first, then freshest lastSeenMs, then deterministic satelliteId/roomId tie-break.
    candidates.sort((a, b) => {
      const aElig = a.active && this.isFresh(a.lastSeenMs, nowMs) ? 1 : 0;
      const bElig = b.active && this.isFresh(b.lastSeenMs, nowMs) ? 1 : 0;
      if (aElig !== bElig) return bElig - aElig;
      if (a.lastSeenMs !== b.lastSeenMs) return b.lastSeenMs - a.lastSeenMs;
      const aKey = `${a.satelliteId ?? ""}|${a.roomId ?? ""}`;
      const bKey = `${b.satelliteId ?? ""}|${b.roomId ?? ""}`;
      return aKey.localeCompare(bKey);
    });
    return candidates[0];
  }

  /** Records a presence heartbeat for one of the 4 endpoints and returns the updated active endpoint resolution. */
  recordPresence(
    heartbeat: Omit<EndpointPresenceHeartbeat, "lastSeenMs"> & { lastSeenMs?: number },
  ): ActiveEndpointResolution {
    const nowMs = this.now();
    const rawSeen =
      typeof heartbeat.lastSeenMs === "number" && Number.isFinite(heartbeat.lastSeenMs)
        ? Math.min(heartbeat.lastSeenMs, nowMs + 5_000)
        : nowMs;
    const normalized: EndpointPresenceHeartbeat = {
      endpoint: heartbeat.endpoint,
      active: heartbeat.active === true,
      lastSeenMs: Math.trunc(rawSeen),
      ...(heartbeat.screenLocked !== undefined ? { screenLocked: heartbeat.screenLocked === true } : {}),
      ...(heartbeat.suspended !== undefined ? { suspended: heartbeat.suspended === true } : {}),
      ...(typeof heartbeat.idleSeconds === "number" && Number.isFinite(heartbeat.idleSeconds)
        ? { idleSeconds: Math.max(0, Math.trunc(heartbeat.idleSeconds)) }
        : {}),
      ...(heartbeat.unlocked !== undefined ? { unlocked: heartbeat.unlocked === true } : {}),
      ...(heartbeat.wristOn !== undefined ? { wristOn: heartbeat.wristOn === true } : {}),
      ...(heartbeat.glassesWorn !== undefined ? { glassesWorn: heartbeat.glassesWorn === true } : {}),
      ...(typeof heartbeat.roomId === "string" && heartbeat.roomId.trim()
        ? { roomId: heartbeat.roomId.trim().slice(0, 64) }
        : {}),
      ...(typeof heartbeat.satelliteId === "string" && heartbeat.satelliteId.trim()
        ? { satelliteId: heartbeat.satelliteId.trim().slice(0, 64) }
        : {}),
      ...(typeof heartbeat.deviceId === "string" && heartbeat.deviceId.trim()
        ? { deviceId: heartbeat.deviceId.trim().slice(0, 96) }
        : {}),
      ...(typeof heartbeat.deviceName === "string" && heartbeat.deviceName.trim()
        ? { deviceName: heartbeat.deviceName.trim().slice(0, 64) }
        : {}),
    };

    if (normalized.endpoint === "room_voice_pe") {
      const satKey = normalized.satelliteId ?? normalized.roomId ?? "default";
      this.roomSatellites.set(satKey, normalized);
      if (this.roomSatellites.size > 32) {
        const oldest = this.roomSatellites.keys().next().value;
        if (oldest) this.roomSatellites.delete(oldest);
      }
      const freshestRoom = this.pickFreshestRoomHeartbeat(nowMs);
      if (freshestRoom) this.heartbeats.set("room_voice_pe", freshestRoom);
    } else {
      this.heartbeats.set(normalized.endpoint, normalized);
    }

    const prev = this.lastResolvedEndpoint;
    const resolved = this.resolveActiveEndpoint(nowMs);
    if (prev !== resolved.endpoint) {
      this.epoch += 1;
      this.lastResolvedEndpoint = resolved.endpoint;
      this.emit({
        type: "presence_changed",
        activeEndpoint: resolved.endpoint,
        previousEndpoint: prev,
        epoch: this.epoch,
        atMs: nowMs,
      });
      return { ...resolved, epoch: this.epoch };
    }
    return resolved;
  }

  /**
   * Resolves the single highest-priority fresh & eligible endpoint using explicit tie-breaking:
   *   `active desktop input` -> `unlocked phone` -> `wrist-on Wear OS` -> `last-heard Wyoming room satellite`.
   */
  resolveActiveEndpoint(nowMs = this.now()): ActiveEndpointResolution {
    const roomHb = this.pickFreshestRoomHeartbeat(nowMs);
    const orderedCandidates: {
      endpoint: ContinuityEndpoint;
      hb: EndpointPresenceHeartbeat | undefined;
      view: EndpointPresenceView;
    }[] = CONTINUITY_ENDPOINTS.map((endpoint) => {
      const hb = endpoint === "room_voice_pe" ? roomHb : this.heartbeats.get(endpoint);
      return { endpoint, hb, view: this.evaluateEndpoint(endpoint, hb, nowMs) };
    });

    const eligible = orderedCandidates
      .filter((entry) => entry.view.eligible)
      .sort((a, b) => {
        if (a.view.priorityRank !== b.view.priorityRank) {
          return a.view.priorityRank - b.view.priorityRank;
        }
        const aSeen = a.hb?.lastSeenMs ?? 0;
        const bSeen = b.hb?.lastSeenMs ?? 0;
        if (aSeen !== bSeen) return bSeen - aSeen;
        return a.endpoint.localeCompare(b.endpoint);
      });

    const winner = eligible[0];
    if (winner && winner.hb) {
      return {
        endpoint: winner.endpoint,
        reason: winner.view.reason,
        heartbeat: winner.hb,
        ...(winner.hb.roomId ? { roomId: winner.hb.roomId } : {}),
        ...(winner.hb.satelliteId ? { satelliteId: winner.hb.satelliteId } : {}),
        ...(winner.hb.deviceId ? { deviceId: winner.hb.deviceId } : {}),
        fallbackUsed: false,
        epoch: this.epoch,
      };
    }

    const desktopHb = this.heartbeats.get("desktop") ?? null;
    return {
      endpoint: "desktop",
      reason: "fallback_desktop_local",
      heartbeat: desktopHb,
      fallbackUsed: true,
      epoch: this.epoch,
    };
  }

  private pruneExpiredLeases(nowMs: number): void {
    for (const [id, lease] of this.leases) {
      if (!lease.dismissed && lease.expiresAtMs <= nowMs) {
        this.leases.delete(id);
        this.leasePayloads.delete(id);
      }
    }
  }

  /**
   * Issues a single exclusive delivery lease for `notificationId` to the winning endpoint.
   * Guarantees `0` duplicate alerts (re-issuing an already-leased or dismissed ID never re-delivers)
   * and enforces fail-closed `evaluateHandoffPrivacy()` + Watch/Room non-prose redaction.
   */
  issueLease(input: IssueNotificationLeaseInput): IssueNotificationLeaseResult {
    const nowMs = input.nowMs ?? this.now();
    this.pruneExpiredLeases(nowMs);
    const notificationId = input.notificationId.trim();
    if (!notificationId || notificationId.length > 128) {
      return {
        ok: false,
        delivered: false,
        duplicate: false,
        dismissed: false,
        lease: null,
        payload: null,
        reason: "invalid_notification_id",
      };
    }

    if (this.dismissedIds.has(notificationId)) {
      return {
        ok: false,
        delivered: false,
        duplicate: false,
        dismissed: true,
        lease: this.leases.get(notificationId) ?? null,
        payload: null,
        reason: "already_dismissed",
      };
    }

    const existing = this.leases.get(notificationId);
    if (existing && !existing.dismissed && existing.expiresAtMs > nowMs) {
      return {
        ok: true,
        delivered: false,
        duplicate: true,
        dismissed: false,
        lease: existing,
        payload: null,
        reason: "already_leased",
      };
    }

    const privacy = input.privacy ? evaluateHandoffPrivacy(input.privacy) : { blocked: false, reasons: [] };
    const resolved = this.resolveActiveEndpoint(nowMs);
    const targetEndpoint: ContinuityEndpoint = privacy.blocked ? "desktop" : resolved.endpoint;
    const payloadMode: NotificationLeasePayloadMode =
      targetEndpoint === "watch"
        ? "card_minimal"
        : targetEndpoint === "room_voice_pe"
          ? "tone_minimal"
          : targetEndpoint === "xr_hud"
            ? "hud_glance"
            : "full";

    this.epoch += 1;
    const ttlMs = Math.max(1_000, Math.trunc(input.leaseTtlMs ?? this.leaseTtlMs));
    const lease: NotificationLease = {
      leaseId: `lease_${randomBytes(10).toString("base64url")}`,
      notificationId,
      targetEndpoint,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      epoch: this.epoch,
      privacyConstrainedToDesktop: privacy.blocked,
      privacyReasons: privacy.reasons,
      payloadMode,
      ...(!privacy.blocked && resolved.roomId ? { roomId: resolved.roomId } : {}),
      ...(!privacy.blocked && resolved.satelliteId ? { satelliteId: resolved.satelliteId } : {}),
      ...(!privacy.blocked && resolved.deviceId ? { deviceId: resolved.deviceId } : {}),
      dismissed: false,
    };

    const payload = buildEndpointNotificationPayload(lease, input);
    if (this.leases.size >= MAX_ACTIVE_LEASES) {
      const oldest = this.leases.keys().next().value;
      if (oldest) {
        this.leases.delete(oldest);
        this.leasePayloads.delete(oldest);
      }
    }
    this.leases.set(notificationId, lease);
    this.leasePayloads.set(notificationId, input);
    this.emit({ type: "lease_issued", lease, payload });

    return {
      ok: true,
      delivered: true,
      duplicate: false,
      dismissed: false,
      lease,
      payload,
      reason: privacy.blocked ? "privacy_desktop_only" : resolved.reason,
    };
  }

  /**
   * Dismisses `notificationId` from `byEndpoint` and immediately broadcasts revocation
   * to all other connected endpoints so alerts clear synchronously across Desktop/Phone/Watch/Room.
   */
  dismissNotification(
    notificationId: string,
    byEndpoint: ContinuityEndpoint,
    nowMs = this.now(),
  ): NotificationDismissalEvent {
    const cleanId = notificationId.trim().slice(0, 128);
    this.epoch += 1;
    const existing = this.leases.get(cleanId);
    if (existing) {
      this.leases.set(cleanId, {
        ...existing,
        dismissed: true,
        dismissedBy: byEndpoint,
        dismissedAtMs: nowMs,
        epoch: this.epoch,
      });
    }
    this.leasePayloads.delete(cleanId);
    if (this.dismissedIds.size >= MAX_DISMISSED_IDS) {
      const oldest = this.dismissedIds.keys().next().value;
      if (oldest) this.dismissedIds.delete(oldest);
    }
    this.dismissedIds.set(cleanId, nowMs);

    const event: NotificationDismissalEvent = {
      type: "notification_dismissed",
      notificationId: cleanId,
      leaseId: existing?.leaseId ?? null,
      dismissedBy: byEndpoint,
      targetEndpoints: CONTINUITY_ENDPOINTS.filter((ep) => ep !== byEndpoint),
      epoch: this.epoch,
      dismissedAtMs: nowMs,
    };
    this.recentDismissals.push(event);
    if (this.recentDismissals.length > MAX_RECENT_DISMISSALS) {
      this.recentDismissals.splice(0, this.recentDismissals.length - MAX_RECENT_DISMISSALS);
    }
    this.emit(event);
    return event;
  }

  /**
   * Desktop `powerMonitor` suspend / lock hook: yields desktop's active presence & revokes
   * desktop leases cleanly (optionally handing off non-private pending alerts to the next
   * unlocked Phone/Watch/Room endpoint in a strictly higher epoch with `0` duplicate holders).
   */
  onDesktopSuspend(options?: {
    nowMs?: number;
    reason?: string;
    handoffActiveDesktopLeases?: boolean;
  }): {
    activeEndpoint: ContinuityEndpoint;
    revokedDesktopLeaseIds: string[];
    handedOffLeases: NotificationLease[];
    epoch: number;
  } {
    const nowMs = options?.nowMs ?? this.now();
    this.pruneExpiredLeases(nowMs);
    const prevDesktop = this.heartbeats.get("desktop");
    const resolution = this.recordPresence({
      endpoint: "desktop",
      active: false,
      suspended: true,
      screenLocked: true,
      idleSeconds: prevDesktop?.idleSeconds ?? this.desktopAwayIdleSeconds,
      lastSeenMs: nowMs,
    });

    const revokedDesktopLeaseIds: string[] = [];
    const handedOffLeases: NotificationLease[] = [];

    for (const [id, lease] of [...this.leases.entries()]) {
      if (lease.dismissed || lease.targetEndpoint !== "desktop") continue;
      if (lease.privacyConstrainedToDesktop) continue;
      if (resolution.endpoint === "desktop") continue;

      // Always revoke desktop's exclusive hold FIRST before handing off to another endpoint.
      this.epoch += 1;
      revokedDesktopLeaseIds.push(lease.leaseId);
      this.emit({
        type: "lease_revoked",
        notificationId: id,
        leaseId: lease.leaseId,
        endpoint: "desktop",
        reason: options?.reason ?? "desktop_suspend",
        epoch: this.epoch,
        atMs: nowMs,
      });

      if (options?.handoffActiveDesktopLeases === true) {
        const storedInput = this.leasePayloads.get(id);
        const nextMode: NotificationLeasePayloadMode =
          resolution.endpoint === "watch"
            ? "card_minimal"
            : resolution.endpoint === "room_voice_pe"
              ? "tone_minimal"
              : resolution.endpoint === "xr_hud"
                ? "hud_glance"
                : "full";
        const nextLease: NotificationLease = {
          ...lease,
          leaseId: `lease_${randomBytes(10).toString("base64url")}`,
          targetEndpoint: resolution.endpoint,
          issuedAtMs: nowMs,
          expiresAtMs: Math.max(lease.expiresAtMs, nowMs + this.leaseTtlMs),
          epoch: this.epoch,
          payloadMode: nextMode,
          ...(resolution.roomId ? { roomId: resolution.roomId } : {}),
          ...(resolution.satelliteId ? { satelliteId: resolution.satelliteId } : {}),
          ...(resolution.deviceId ? { deviceId: resolution.deviceId } : {}),
        };
        this.leases.set(id, nextLease);
        handedOffLeases.push(nextLease);
        const payload = buildEndpointNotificationPayload(
          nextLease,
          storedInput ?? {
            notificationId: id,
            category: "system",
            urgency: "timely",
            title: "Astra alert",
          },
        );
        this.emit({ type: "lease_issued", lease: nextLease, payload });
      } else {
        this.leases.delete(id);
        this.leasePayloads.delete(id);
      }
    }

    return {
      activeEndpoint: resolution.endpoint,
      revokedDesktopLeaseIds,
      handedOffLeases,
      epoch: this.epoch,
    };
  }

  /** Desktop `powerMonitor` resume / unlock hook: reclaims desktop presence cleanly without re-firing alerts. */
  onDesktopResume(options?: { nowMs?: number }): {
    activeEndpoint: ContinuityEndpoint;
    epoch: number;
  } {
    const nowMs = options?.nowMs ?? this.now();
    this.pruneExpiredLeases(nowMs);
    const resolution = this.recordPresence({
      endpoint: "desktop",
      active: true,
      suspended: false,
      screenLocked: false,
      idleSeconds: 0,
      lastSeenMs: nowMs,
    });
    return {
      activeEndpoint: resolution.endpoint,
      epoch: this.epoch,
    };
  }

  getLease(notificationId: string): NotificationLease | null {
    return this.leases.get(notificationId.trim()) ?? null;
  }

  isDismissed(notificationId: string): boolean {
    return this.dismissedIds.has(notificationId.trim());
  }

  /** Returns a UI- and API-safe snapshot of all 4 endpoints, active leases, room status, and recent dismissals. */
  snapshot(nowMs = this.now()): FourDeviceContinuitySnapshot {
    this.pruneExpiredLeases(nowMs);
    const resolved = this.resolveActiveEndpoint(nowMs);
    const roomHb = this.pickFreshestRoomHeartbeat(nowMs);
    const endpoints: EndpointPresenceView[] = CONTINUITY_ENDPOINTS.map((endpoint) => {
      const hb = endpoint === "room_voice_pe" ? roomHb : this.heartbeats.get(endpoint);
      return this.evaluateEndpoint(endpoint, hb, nowMs);
    });
    const activeLeases = [...this.leases.values()].filter(
      (lease) => !lease.dismissed && lease.expiresAtMs > nowMs,
    );
    return {
      activeEndpoint: resolved.endpoint,
      activeReason: resolved.reason,
      epoch: this.epoch,
      stalenessTtlMs: this.stalenessTtlMs,
      leaseTtlMs: this.leaseTtlMs,
      activeRoom:
        roomHb && roomHb.active
          ? {
              roomId: roomHb.roomId ?? "default",
              satelliteId: roomHb.satelliteId ?? roomHb.roomId ?? "voice-pe",
              lastSeenMs: roomHb.lastSeenMs,
              fresh: this.isFresh(roomHb.lastSeenMs, nowMs),
            }
          : null,
      endpoints,
      activeLeases,
      dismissedCount: this.dismissedIds.size,
      recentDismissals: [...this.recentDismissals],
    };
  }
}
