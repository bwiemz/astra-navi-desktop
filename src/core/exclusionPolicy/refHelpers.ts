import {
  isFileName,
  normalizeFileUriCandidate,
  normalizeLeadingEncodedUrlPrefix,
} from "../privacyDefaults.ts";
import { safePercentDecode } from "../riskRules.ts";
import {
  FILE_URI_PREFIX_RE,
  WINDOWS_ENV_PATH_PREFIX_RE,
  safePercentDecodeNonWs,
} from "./pathPatterns.ts";
import type { DomainCandidateMatch } from "./types.ts";

const TRAILING_REF_PUNCTUATION = new Set([..."?!|@&#+$*:=^."]);
const TRAILING_REF_LABELS = ["path:", "uri:", "url:"] as const;

/**
 * `ref` without the punctuation and `path:`, `uri:` or `url:` labels (any case) at its end: what
 * `ref.replace(/(?:[.?!|@&#+$*:=^]+|(?:path|uri|url):)+$/i, "")` gives, in linear time. That
 * expression's repetition inside a repetition tries every way of splitting a run of punctuation
 * that does not reach the end, which doubles with each character: 20 dots after a path in a
 * memory's text took 130 ms, and 40 would have held her up for days.
 */
export function stripTrailingRefPunctuation(ref: string): string {
  // The earliest place from which the rest of `ref` is all such pieces, found from the end. A
  // piece is at most 5 characters long, so past 5 places with none there can be no more.
  const reaches = new Uint8Array(ref.length + 1);
  reaches[ref.length] = 1;
  let earliest = ref.length;
  for (let i = ref.length; i > 0 && i >= earliest - 5; i -= 1) {
    if (reaches[i] === 0) continue;
    earliest = i;
    if (TRAILING_REF_PUNCTUATION.has(ref[i - 1] ?? "")) reaches[i - 1] = 1;
    for (const label of TRAILING_REF_LABELS) {
      if (i >= label.length && ref.slice(i - label.length, i).toLowerCase() === label) {
        reaches[i - label.length] = 1;
      }
    }
  }
  if (reaches[0] === 1) earliest = 0;
  return ref.slice(0, earliest);
}

export const NON_SPACE_URL_SPAN_RE =
  /[^ \f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000"'`()<>[\]{},;]+/g;

export function normalizeEncodedUrlPrefixesInText(raw: string): string {
  return raw
    .replace(
      /(^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d)|%)(https?)(?:%(?:25)*3a|:)(?:[/\\]|%(?:25)*(?:2f|5c)){2,}/gi,
      "$1$2://",
    )
    .replace(
      /(^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d))((?:(?!file(?::|%(?:25)*3a)|https?(?::|%(?:25)*3a))[A-Za-z0-9+._-]{1,64}(?::|%(?:25)*3a))?)((?:[/\\]|%(?:25)*(?:2f|5c)){2,})/gi,
      (match, p1: string, p2: string, slashes: string, offset: number, fullStr: string) => {
        if (/^\\+$/.test(slashes)) return match;
        if (!p2 && p1 === ":" && /(?:^|[^A-Za-z0-9+._-])(?:file|https?):$/i.test(fullStr.slice(0, offset + 1))) {
          return match;
        }
        return `${p1}${p2 ? p2.replace(/%(?:25)*3a$/i, ":") : ""}//`;
      },
    );
}

const PROTOCOL_RELATIVE_URL_RE =
  /^\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?|localhost\.?|\[[0-9a-f.]*:[0-9a-f:.]*\])(?::\d+)?(?:[/\\?#]|%(?:25)*(?:2f|5c|3f|23)|$)/i;

/**
 * Extracts a normalized URL (`https://...` or `//host...`) from a ref or labeled ref
 * when its leading encoded slash/scheme prefix decodes to a network/protocol-relative URL,
 * returning `null` for plain filesystem paths and `file:` URIs.
 */
export function extractUrlCandidateFromRef(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (normalizeFileUriCandidate(t) !== null) {
    return null;
  }
  const decoded = safePercentDecode(t).trim();
  if (FILE_URI_PREFIX_RE.test(t) || FILE_URI_PREFIX_RE.test(decoded)) {
    return null;
  }
  const candidates = [t, normalizeLeadingEncodedUrlPrefix(t), normalizeEncodedUrlPrefixesInText(t)];
  const decodedNonWs = safePercentDecodeNonWs(t).trim();
  if (decodedNonWs && decodedNonWs !== t) {
    candidates.push(
      decodedNonWs,
      normalizeLeadingEncodedUrlPrefix(decodedNonWs),
      normalizeEncodedUrlPrefixesInText(decodedNonWs),
    );
  }
  if (/[\t\r\n]/.test(t) && !/[ \f\v\u00a0]/.test(t)) {
    const collapsed = t.replace(/[\t\r\n]+/g, "");
    if (
      collapsed &&
      !FILE_URI_PREFIX_RE.test(collapsed) &&
      normalizeFileUriCandidate(collapsed) === null
    ) {
      candidates.push(
        collapsed,
        normalizeLeadingEncodedUrlPrefix(collapsed),
        normalizeEncodedUrlPrefixesInText(collapsed),
      );
    }
  }
  for (const cand of candidates) {
    if (!cand || FILE_URI_PREFIX_RE.test(cand) || normalizeFileUriCandidate(cand) !== null) continue;
    if (/^https?:\/\//i.test(cand) || PROTOCOL_RELATIVE_URL_RE.test(cand)) {
      return cand;
    }
    const strippedLabel = cand.replace(/^(?!file:|https?:)[A-Za-z0-9+._-]+:(?=\/\/)/i, "");
    if (strippedLabel !== cand && PROTOCOL_RELATIVE_URL_RE.test(strippedLabel)) {
      return strippedLabel;
    }
  }
  return null;
}

export function isFileOrUrlToken(token: string): "url" | "path" | null {
  const t = token.trim();
  if (!t) return null;
  if (normalizeFileUriCandidate(t) !== null) {
    return "path";
  }
  const tStripped = t.replace(/^(?!file:|https?:)[A-Za-z0-9+._-]+:(?=\/\/)/i, "");
  const prefixNorm = normalizeLeadingEncodedUrlPrefix(t);
  const prefixNormStripped = prefixNorm.replace(/^(?!file:|https?:)[A-Za-z0-9+._-]+:(?=\/\/)/i, "");
  const decoded = safePercentDecode(t).trim();
  const decodedNonWs = safePercentDecodeNonWs(t).trim();
  const collapsed =
    /[\t\r\n]/.test(t) && !/[ \f\v\u00a0]/.test(t) ? t.replace(/[\t\r\n]+/g, "") : "";
  const collapsedPrefixNorm = collapsed ? normalizeLeadingEncodedUrlPrefix(collapsed) : "";
  if (
    (collapsed && normalizeFileUriCandidate(collapsed) !== null) ||
    (collapsedPrefixNorm && normalizeFileUriCandidate(collapsedPrefixNorm) !== null) ||
    normalizeFileUriCandidate(prefixNorm) !== null
  ) {
    return "path";
  }
  if (
    /^https?:\/\//i.test(t) ||
    PROTOCOL_RELATIVE_URL_RE.test(t) ||
    PROTOCOL_RELATIVE_URL_RE.test(tStripped) ||
    (prefixNorm !== t &&
      (/^https?:\/\//i.test(prefixNorm) ||
        PROTOCOL_RELATIVE_URL_RE.test(prefixNorm) ||
        PROTOCOL_RELATIVE_URL_RE.test(prefixNormStripped))) ||
    (decoded !== t && (/^https?:\/\//i.test(decoded) || PROTOCOL_RELATIVE_URL_RE.test(decoded))) ||
    (decodedNonWs !== t &&
      decodedNonWs !== decoded &&
      (/^https?:\/\//i.test(decodedNonWs) || PROTOCOL_RELATIVE_URL_RE.test(decodedNonWs))) ||
    (collapsed &&
      !FILE_URI_PREFIX_RE.test(collapsed) &&
      (/^https?:\/\//i.test(collapsed) ||
        PROTOCOL_RELATIVE_URL_RE.test(collapsed) ||
        /^https?:\/\//i.test(collapsedPrefixNorm) ||
        PROTOCOL_RELATIVE_URL_RE.test(collapsedPrefixNorm)))
  ) {
    return "url";
  }
  if (
    FILE_URI_PREFIX_RE.test(t) ||
    FILE_URI_PREFIX_RE.test(decoded) ||
    WINDOWS_ENV_PATH_PREFIX_RE.test(t) ||
    (decoded !== t && WINDOWS_ENV_PATH_PREFIX_RE.test(decoded)) ||
    t.startsWith("/") ||
    t === "~" ||
    t.startsWith("~/") ||
    t.startsWith("~\\") ||
    /^[a-zA-Z]:(?:[\\/]|~(?:[\\/]|$)|[^/\s:]*[\\/.])/.test(t)
  ) {
    return "path";
  }
  return null;
}

const DOMAIN_CANDIDATE_RE =
  /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\]|(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\]|(?:url|uri):)\/\/)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?(?::\d+)?(?:[/\\][^\s"'`()<>[\]{},;]*)?)(?=$|[\s"'`()<>[\]{},;?#&!@\\])/gi;

export function isEmailAddressDomainMatch(
  line: string,
  candStart: number,
  candidate: string,
): boolean {
  if (candStart <= 0 || line[candStart - 1] !== "@") return false;
  // Email address domains never contain URL path segments or backslashes.
  if (/[/:\\]/.test(candidate)) return false;
  let localStart = candStart - 1;
  while (localStart > 0 && /[A-Za-z0-9._%+-]/.test(line[localStart - 1] ?? "")) {
    localStart -= 1;
  }
  if (localStart === candStart - 1) return false;
  if (localStart === 0) return true;
  const prevChar = line[localStart - 1] ?? "";
  if (/[\s"'`()<>[\]{},;|&=?!#*]/.test(prevChar)) return true;
  if (prevChar === ":" && /(?:^|[\s"'`()<>[\]{},;|])mailto:$/i.test(line.slice(0, localStart))) {
    return true;
  }
  return false;
}

export function isUrlUserinfoDomainMatch(
  line: string,
  candStart: number,
  candEnd: number,
): boolean {
  if (candEnd >= line.length || line[candEnd] !== "@") return false;
  let tokenStart = candStart;
  while (tokenStart > 0 && !/[\s"'`()<>[\]{},;|]/.test(line[tokenStart - 1] ?? "")) {
    tokenStart -= 1;
  }
  const tokenPrefix = line.slice(tokenStart, candStart);
  return /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'`()<>[\]{},;@]*$/i.test(tokenPrefix);
}

export function scanDomainCandidateMatches(text: string): DomainCandidateMatch[] {
  const out: DomainCandidateMatch[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    DOMAIN_CANDIDATE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DOMAIN_CANDIDATE_RE.exec(line)) !== null) {
      const rawCand = m[1] ?? "";
      const candidate = rawCand.trim().replace(/\\/g, "/");
      if (candidate) {
        const candEnd = m.index + m[0].length;
        const candStart = candEnd - rawCand.length;
        out.push({ candidate, line, candStart, candEnd });
      }
      // Step back 1 char so adjacent delimited tokens (e.g. `@host1,@host2`) are all scanned.
      if (DOMAIN_CANDIDATE_RE.lastIndex > 0) {
        DOMAIN_CANDIDATE_RE.lastIndex -= 1;
      }
    }
  }
  return out;
}

export function extractDomainCandidates(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { candidate, line, candStart, candEnd } of scanDomainCandidateMatches(text)) {
    if (isUrlUserinfoDomainMatch(line, candStart, candEnd)) continue;
    // `jan@bank.rs`: what follows is a site, though without the scheme it could be a file.
    const isMailHost =
      isEmailAddressDomainMatch(line, candStart, candidate) &&
      isFileName(candidate.toLowerCase(), candidate);
    const site = isMailHost ? `https://${candidate}` : candidate;
    if (!seen.has(site)) {
      seen.add(site);
      out.push(site);
    }
  }
  return out;
}
