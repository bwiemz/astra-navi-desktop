import { normalizeFileUriCandidate } from "../privacyDefaults.ts";
import { safePercentDecode } from "../riskRules.ts";
import { PureStringMemo } from "../pathCheckMemo.ts";
import {
  FILE_URI_PREFIX_RE,
  WINDOWS_ENV_PATH_PREFIX_RE,
  decodeFileUrlInput,
  safePercentDecodeNonWs,
} from "./pathPatterns.ts";
import {
  NON_SPACE_URL_SPAN_RE,
  extractUrlCandidateFromRef,
  isFileOrUrlToken,
  normalizeEncodedUrlPrefixesInText,
  stripTrailingRefPunctuation,
} from "./refHelpers.ts";
import type { MemoryRefTarget } from "./types.ts";

// Both are functions of their text alone, asked again for the same text on every check of a
// memory (each search, each listing): what they found is kept for the most recent texts.
const crossSlashVariantsMemo = new PureStringMemo<readonly string[]>(2048, 4096);
const memoryPathRefsMemo = new PureStringMemo<readonly MemoryRefTarget[]>(2048, 4096);

/** Lets go of the texts they were asked for. */
export function forgetTextsCheckedForRefs(): void {
  crossSlashVariantsMemo.clear();
  memoryPathRefsMemo.clear();
}

export function getCrossSlashAtPlusVariants(rawPath: string): string[] {
  return [...crossSlashVariantsMemo.get(rawPath, () => computeCrossSlashAtPlusVariants(rawPath))];
}

function computeCrossSlashAtPlusVariants(rawPath: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^[A-Za-z]:$/.test(trimmed)) return [];
  const out = new Set<string>();
  const decoded = decodeFileUrlInput(trimmed).trim();
  for (const base of new Set([trimmed, decoded])) {
    if (!base || /^https?:\/\//i.test(base) || /^[A-Za-z]:$/.test(base)) continue;
    const prefixMatch = /^(file:(?:\/\/(?:localhost)?)?(?:\/?[A-Za-z]:)?|\/?[A-Za-z]:)/i.exec(base);
    const schemeOrDrivePrefix = prefixMatch ? prefixMatch[0] : "";
    const rest = base.slice(schemeOrDrivePrefix.length);
    const strippedRest = rest
      .replace(/[:=#$?&!][\s\S]*$/, "")
      .replace(/(?<![/\\])[@+][\s\S]*$/, "")
      .trim();
    const candidate = `${schemeOrDrivePrefix}${strippedRest}`.trim();
    if (
      candidate &&
      candidate !== base &&
      !/^(?:file:(?:\/\/(?:localhost)?)?|\/?[A-Za-z]:)$/i.test(candidate)
    ) {
      out.add(candidate);
      const punct = stripTrailingRefPunctuation(candidate).trim();
      if (punct && punct !== candidate) {
        out.add(punct);
      }
    }
    for (const extracted of extractMemoryPathRefs({ sourceExcerpt: base })) {
      if (extracted.isUrlField || extracted.skipPathGlobs) continue;
      if (extracted.ref && extracted.ref !== base && extracted.ref !== trimmed) {
        out.add(extracted.ref);
      }
    }
  }
  return [...out];
}

export function extractMemoryPathRefs(
  memory: { tags?: readonly string[]; sourceExcerpt?: string },
): MemoryRefTarget[] {
  const { tags, sourceExcerpt } = memory;
  // Only plain text is remembered; anything else (from untrusted JSON, say) is worked out anew.
  const plain =
    (tags === undefined || (Array.isArray(tags) && tags.every((t) => typeof t === "string"))) &&
    (sourceExcerpt === undefined || typeof sourceExcerpt === "string");
  if (!plain) return computeMemoryPathRefs(memory);
  const key = JSON.stringify([tags ?? null, sourceExcerpt ?? null]);
  return memoryPathRefsMemo
    .get(key, () => computeMemoryPathRefs({ tags, sourceExcerpt }))
    .map((entry) => ({ ...entry }));
}

function computeMemoryPathRefs(memory: {
  tags?: readonly string[];
  sourceExcerpt?: string;
}): MemoryRefTarget[] {
  const refs: MemoryRefTarget[] = [];
  const seen = new Map<string, MemoryRefTarget>();
  const add = (rawRef: string, isUrlField: boolean, skipPathGlobs = false): void => {
    const ref = rawRef.trim();
    if (!ref) return;
    const key = `${isUrlField ? "U" : "P"}:${ref}`;
    const existing = seen.get(key);
    if (existing) {
      if (!skipPathGlobs && existing.skipPathGlobs) {
        delete existing.skipPathGlobs;
      }
      return;
    }
    const entry: MemoryRefTarget = skipPathGlobs
      ? { ref, isUrlField, skipPathGlobs: true }
      : { ref, isUrlField };
    seen.set(key, entry);
    refs.push(entry);
  };
  const addPathVariant = (rawRef: string, skipPathGlobs = false): void => {
    const ref = rawRef.trim();
    if (!ref) return;
    add(ref, false, skipPathGlobs);
    if (/^https?:\/\//i.test(ref) || /^[A-Za-z]:$/.test(ref)) return;
    const nulStripped = ref.replace(/\0[\s\S]*$/, "").trim();
    if (nulStripped && nulStripped !== ref) {
      add(nulStripped, false, skipPathGlobs);
    }
    const baseSet = new Set<string>([ref]);
    if (nulStripped) baseSet.add(nulStripped);
    for (const item of [...baseSet]) {
      const punctStripped = stripTrailingRefPunctuation(item).trim();
      if (punctStripped && punctStripped !== item) {
        add(punctStripped, false, skipPathGlobs);
        baseSet.add(punctStripped);
      }
    }
    for (const base of baseSet) {
      if (/^[A-Za-z]:$/.test(base)) continue;
      const lastSep = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"));
      const dirPart = lastSep >= 0 ? base.slice(0, lastSep + 1) : "";
      const tail = lastSep >= 0 ? base.slice(lastSep + 1) : base;
      const tailStripped = tail.replace(/[:=#$?@!+&\0][^/\\]*$/, "").trim();
      if (tailStripped && tailStripped !== tail) {
        const candidate = `${dirPart}${tailStripped}`.trim();
        if (candidate) {
          add(candidate, false, skipPathGlobs);
          const candidatePunct = stripTrailingRefPunctuation(candidate).trim();
          if (candidatePunct && candidatePunct !== candidate) {
            add(candidatePunct, false, skipPathGlobs);
          }
        }
      }
      const prefixMatch = /^(file:(?:\/\/(?:localhost)?)?(?:\/?[A-Za-z]:)?|\/?[A-Za-z]:)/i.exec(base);
      const schemeOrDrivePrefix = prefixMatch ? prefixMatch[0] : "";
      const rest = base.slice(schemeOrDrivePrefix.length);
      const crossSlashRest = rest.replace(/[:=#$?&!][\s\S]*$/, "").trim();
      const crossSlashCandidate = `${schemeOrDrivePrefix}${crossSlashRest}`.trim();
      if (
        crossSlashCandidate &&
        crossSlashCandidate !== base &&
        !/^(?:file:(?:\/\/(?:localhost)?)?|\/?[A-Za-z]:)$/i.test(crossSlashCandidate)
      ) {
        add(crossSlashCandidate, false, skipPathGlobs);
        const crossPunct = stripTrailingRefPunctuation(crossSlashCandidate).trim();
        if (crossPunct && crossPunct !== crossSlashCandidate) {
          add(crossPunct, false, skipPathGlobs);
        }
      }
    }
  };

const CPP_SYSTEM_ROOT_SEGMENT_RE =
  /^\/+(?:etc|proc|sys|dev|var|run|root|home|Users|tmp|private|mnt|opt|srv|usr)(?:\/|$)/i;
const CPP_LEADING_SLASH_SPECIAL_TARGET_RE =
  /^\/+(?:~(?:\/|$)|[A-Za-z]:(?:\/|$|~(?:\/|$))|file:)/i;

function isCppSegmentSplit(leftRaw: string, rightRaw: string): boolean {
  const leftNorm = leftRaw.replace(/\\/g, "/");
  const rightNorm = rightRaw.replace(/\\/g, "/");
  if (!/(?:^|\/|\s)[A-Za-z][A-Za-z0-9_-]*\+\+$/.test(leftNorm)) {
    return false;
  }
  if (!rightNorm.startsWith("/")) return false;
  if (
    CPP_SYSTEM_ROOT_SEGMENT_RE.test(rightNorm) ||
    CPP_LEADING_SLASH_SPECIAL_TARGET_RE.test(rightNorm)
  ) {
    return false;
  }
  const leftTop = /^\/([^/]+)\//.exec(leftNorm)?.[1]?.toLowerCase();
  const rightTop = /^\/+([^/]+)(?:\/|$)/.exec(rightNorm)?.[1]?.toLowerCase();
  const sharesRootSegment = Boolean(leftTop && rightTop && leftTop === rightTop);
  return !sharesRootSegment;
}

  const TEXT_REF_PATTERNS: ReadonlyArray<{ re: RegExp; isUrl: boolean }> = [
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d)|%(?=https?:\/\/)|url:|uri:)(https?:\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:\[[0-9a-f.]*:[0-9a-f:.]*\][^\s"'`()<>[\]{},;]*|[^\s"'`()<>[\]{},;]+))/gi,
      isUrl: true,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?:25)*(?:20|09|0a|0d))(?:(?!file:|https?:)[A-Za-z0-9+._-]+:)?(\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?|localhost\.?|\[[0-9a-f.]*:[0-9a-f:.]*\])(?::\d+)?(?:(?:[/\\?#]|%(?:25)*(?:2f|5c|3f|23))[^\s"'`()<>[\]{},;]*|(?=$|[\s"'`()<>[\]{},;!]|:(?!\d))))/gi,
      isUrl: true,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?=file:)|path:|uri:|url:)(file:(?:(?:[\\/]|%(?:25)*(?:2f|5c|%3(?:2%66|5%63)))+[^\s"'`()<>[\]{},;]+|(?:(?:~|%7e)(?=[\\/\s"'`()<>[\]{},;]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?=[\\/\s"'`()<>[\]{},;]|$)))[^\s"'`()<>[\]{},;]*))/gi,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?=~[\\/])|path:|uri:)(~[\\/][^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|%(?=[A-Za-z]:[\\/])|path:|uri:)([A-Za-z]:[\\/][^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|path:|uri:)((?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/][^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
    // POSIX `$HOME/…` and `${HOME}/…`, written as `~/…` wherever paths are compared.
    {
      re: /(?:^|[\s"'`(=;,:[\]{}<>|@&!?#+*^\\-]|path:|uri:)(\$(?:HOME|\{HOME\})[\\/][^\s"'`()<>[\]{},;]+)/g,
      isUrl: false,
    },
    {
      re: /(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\-]|%(?=\/)|(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\-]):(?!\/\/)|(?:[^\s"'`(=;,[\]{}<>|@&!?#+$*^\\-][A-Za-z]|(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{2,}|[0-9]):(?!\/\/))(\/[^\s"'`()<>[\]{},;]+)/gi,
      isUrl: false,
    },
  ];

  const extractRefsFromText = (text: string): void => {
    if (/[\t\r\n]/.test(text)) {
      const seenCollapsed = new Set<string>();
      NON_SPACE_URL_SPAN_RE.lastIndex = 0;
      let spanMatch: RegExpExecArray | null;
      while ((spanMatch = NON_SPACE_URL_SPAN_RE.exec(text)) !== null) {
        const chunk = spanMatch[0];
        if (!/[\t\r\n]/.test(chunk)) continue;
        const parts = chunk.split(/[\t\r\n]+/);
        const pieces: string[] = [];
        let cur = "";
        const startsNewSchemeAt = (idx: number): boolean => {
          const p = parts[idx] ?? "";
          if (!p) return false;
          // Never split mid-scheme when `cur` ends with a partial `file` / `http(s)` prefix
          // (e.g. `f\tile://`, `fi\tle://`, `h\tttps://`).
          if (
            /(?:^|[^A-Za-z])(?:f|fi|fil)$/i.test(cur) &&
            /^(?:ile|le|e)(?::|%(?:25)*3a)/i.test(p)
          ) {
            return false;
          }
          if (
            /(?:^|[^A-Za-z])(?:h|ht|htt|http)$/i.test(cur) &&
            /^(?:ttps?|tps?|ps?|s)(?::|%(?:25)*3a)/i.test(p)
          ) {
            return false;
          }
          if (/^(?:https?:\/\/|file:|\/\/|[A-Za-z0-9+._-]+:\/\/)/i.test(p)) {
            return true;
          }
          // Bounded O(1) lookahead (max 8 parts / 48 chars) for split schemes across ASCII whitespace
          // (e.g. `See\nf\tile:/...` or `See\nf\tile%25%33%61///...`).
          let probe = p;
          for (let j = idx + 1; j < parts.length && j < idx + 8 && probe.length < 48; j += 1) {
            probe += parts[j] ?? "";
            if (
              /^(?:https?(?::|%(?:25)*3a)(?:\/|%2f)|file(?::|%(?:25)*3a)(?:[\\/]|%(?:25)*(?:2f|5c|%3(?:2%66|5%63))|~|%7e|[A-Za-z]:))/i.test(
                probe,
              ) ||
              normalizeFileUriCandidate(probe) !== null
            ) {
              return true;
            }
          }
          return false;
        };
        for (let i = 0; i < parts.length; i += 1) {
          const part = parts[i];
          if (!part) continue;
          if (cur && startsNewSchemeAt(i)) {
            pieces.push(cur);
            cur = part;
          } else {
            cur += part;
          }
        }
        if (cur) pieces.push(cur);

        for (const piece of pieces) {
          for (const sub of piece.split(/(?=(?:https?:\/\/|file:(?:\/\/|[\\/])))/i)) {
            if (!sub || seenCollapsed.has(sub)) continue;
            seenCollapsed.add(sub);
            const normFile = normalizeFileUriCandidate(sub);
            if (normFile) {
              addPathVariant(normFile);
              continue;
            }
            const urlCand = extractUrlCandidateFromRef(sub);
            if (urlCand) {
              add(urlCand, true);
              continue;
            }
            const subVariants = [sub];
            const subNorm = normalizeEncodedUrlPrefixesInText(sub);
            if (subNorm !== sub) subVariants.push(subNorm);
            if (sub.includes("%")) {
              const subDec = safePercentDecodeNonWs(sub);
              if (subDec !== sub) {
                subVariants.push(subDec);
                const subDecNorm = normalizeEncodedUrlPrefixesInText(subDec);
                if (subDecNorm !== subDec) subVariants.push(subDecNorm);
              }
            }
            for (const subVar of subVariants) {
              const normSubFile = normalizeFileUriCandidate(subVar);
              if (normSubFile) {
                addPathVariant(normSubFile);
                continue;
              }
              for (const { re, isUrl } of TEXT_REF_PATTERNS) {
                for (const m of subVar.matchAll(re)) {
                  const ref = m[1];
                  if (!ref) continue;
                  if (isUrl) {
                    add(ref, true);
                  } else {
                    addPathVariant(ref);
                  }
                }
              }
            }
          }
        }
      }
    }

    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      type LineMatch = {
        ref: string;
        start: number;
        tokenEnd: number;
        isUrl: boolean;
        skipPathGlobs: boolean;
      };
      const matches: LineMatch[] = [];
      const seenMatches = new Set<string>();

      const pushMatch = (
        ref: string,
        start: number,
        tokenEnd: number,
        isUrl: boolean,
        skipPathGlobs = false,
      ): void => {
        if (!isUrl && seenMatches.has(`U:${start}:${tokenEnd}`)) return;
        const mKey = `${isUrl ? "U" : "P"}:${start}:${tokenEnd}`;
        if (seenMatches.has(mKey)) return;
        seenMatches.add(mKey);
        if (isUrl) {
          add(ref, true);
        }
        matches.push({ ref, start, tokenEnd, isUrl, skipPathGlobs });
      };

      const collectInto = (
        target: string,
        offset: number,
        re: RegExp,
        isUrl: boolean,
        skipPathGlobs = false,
      ): void => {
        for (const m of target.matchAll(re)) {
          const ref = m[1];
          if (!ref) continue;
          const localStart = (m.index ?? 0) + (m[0].length - ref.length);
          const start = offset + localStart;
          const tokenEnd = start + ref.length;
          if (
            isUrl &&
            ref.startsWith("//") &&
            /(?:^|[^A-Za-z0-9+._-])(?:https?|file):$/i.test(target.slice(0, localStart))
          ) {
            continue;
          }
          if (
            offset === 0 &&
            !isUrl &&
            localStart > 0 &&
            target[localStart - 1] === "+" &&
            isCppSegmentSplit(target.slice(0, localStart), ref)
          ) {
            addPathVariant(ref, true);
            continue;
          }
          pushMatch(ref, start, tokenEnd, isUrl, skipPathGlobs);
        }
      };

      for (const { re, isUrl } of TEXT_REF_PATTERNS) {
        collectInto(line, 0, re, isUrl);
      }

      const AT_PLUS_TARGET_STICKY_RE =
        /(?:~(?:[\\/]|$)|\/|[A-Za-z]:[\\/]|(?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/]|file:(?:\/\/|[\\/]|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))))/iy;
      const STICKY_DELIM_REFS: ReadonlyArray<{
        kind: "http" | "proto" | "file" | "tilde" | "drive" | "env";
        re: RegExp;
        isUrl: boolean;
      }> = [
        {
          kind: "http",
          re: /https?:\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:\[[0-9a-f.]*:[0-9a-f:.]*\][^\s"'`()<>[\]{},;]*|[^\s"'`()<>[\]{},;]+)/iy,
          isUrl: true,
        },
        {
          kind: "proto",
          re: /(?:(?!file:|https?:)[A-Za-z0-9+._-]+:)?(\/\/(?:[^\s/?#\\"'`()<>[\]{},;]*(?:@|%(?:25)*40))?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.?|localhost\.?|\[[0-9a-f.]*:[0-9a-f:.]*\])(?::\d+)?(?:(?:[/\\?#]|%(?:25)*(?:2f|5c|3f|23))[^\s"'`()<>[\]{},;]*|(?=$|[\s"'`()<>[\]{},;!]|:(?!\d))))/iy,
          isUrl: true,
        },
        {
          kind: "file",
          re: /file:(?:(?:[\\/]|%(?:25)*(?:2f|5c|%3(?:2%66|5%63)))+[^\s"'`()<>[\]{},;]+|(?:(?:~|%7e)(?=[\\/\s"'`()<>[\]{},;]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?=[\\/\s"'`()<>[\]{},;]|$)))[^\s"'`()<>[\]{},;]*)/iy,
          isUrl: false,
        },
        {
          kind: "tilde",
          re: /~[\\/][^\s"'`()<>[\]{},;]+/iy,
          isUrl: false,
        },
        {
          kind: "drive",
          re: /[A-Za-z]:[\\/][^\s"'`()<>[\]{},;]+/iy,
          isUrl: false,
        },
        {
          kind: "env",
          re: /(?:%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)|\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}))[\\/][^\s"'`()<>[\]{},;]+/iy,
          isUrl: false,
        },
      ];

      const initialMatches = [...matches];
      for (const m of initialMatches) {
        if (m.isUrl) continue;
        const token = line.slice(m.start, m.tokenEnd);
        for (let k = 1; k < token.length; k += 1) {
          const ch = token[k - 1] ?? "";
          const isStdDelim = ":=|?#&!$^*".includes(ch);
          let isAtPlusDelim = false;
          if (ch === "@" || ch === "+") {
            AT_PLUS_TARGET_STICKY_RE.lastIndex = k;
            isAtPlusDelim = AT_PLUS_TARGET_STICKY_RE.test(token);
          }
          if (!isStdDelim && !isAtPlusDelim) continue;
          const nextCh = token[k] ?? "";
          const afterNextCh = token[k + 1] ?? "";
          const isDoubleSlash = nextCh === "/" && afterNextCh === "/";
          if (ch === ":") {
            if (isDoubleSlash) {
              // Still extract protocol-relative URLs after `:` (e.g., `/foo://chase.com/login`),
              // but do not re-emit `//...` from `https://`, `http://`, or `file://`.
              if (!/(?:^|[^A-Za-z0-9+._-])(?:https?|file):$/i.test(token.slice(0, k))) {
                const protoEntry = STICKY_DELIM_REFS[1];
                if (protoEntry) {
                  protoEntry.re.lastIndex = k;
                  const pm = protoEntry.re.exec(token);
                  if (pm && pm[1]) {
                    pushMatch(pm[1], m.start + k, m.start + k + pm[1].length, true, false);
                  }
                }
              }
              continue;
            }
            if (
              k >= 2 &&
              /[A-Za-z]/.test(token[k - 2] ?? "") &&
              (nextCh === "/" || nextCh === "\\") &&
              (k === 2 ||
                /(?:[\s"'`(=;,:[\]{}<>|@&!?#+$*^\\-]|^file:(?:\/\/(?:localhost)?|[\\/]))$/i.test(
                  token.slice(0, k - 2),
                ))
            ) {
              continue;
            }
          }
          const shouldSkipPathGlobs =
            isAtPlusDelim && ch === "+" && isCppSegmentSplit(token.slice(0, k), token.slice(k));
          let matchedAny = false;
          for (const entry of STICKY_DELIM_REFS) {
            if (entry.kind === "http" && nextCh !== "h" && nextCh !== "H") continue;
            if (entry.kind === "file" && nextCh !== "f" && nextCh !== "F") continue;
            if (entry.kind === "tilde" && nextCh !== "~") continue;
            if (entry.kind === "drive" && (afterNextCh !== ":" || !/[A-Za-z]/.test(nextCh))) continue;
            if (entry.kind === "env" && nextCh !== "%" && nextCh !== "$") continue;
            if (entry.kind === "proto" && !isDoubleSlash) {
              // Only run proto sticky check if there is a `://` nearby or label prefix.
              if (ch === ":" || !/[A-Za-z0-9+._-]/.test(nextCh)) continue;
              const colonPos = token.indexOf("://", k);
              if (colonPos === -1 || colonPos - k > 64) continue;
            }
            entry.re.lastIndex = k;
            const sm = entry.re.exec(token);
            if (!sm) continue;
            const ref = entry.kind === "proto" ? sm[1] : sm[0];
            if (!ref) continue;
            const refStart = entry.kind === "proto" ? m.start + k + (sm[0].length - ref.length) : m.start + k;
            pushMatch(ref, refStart, refStart + ref.length, entry.isUrl, shouldSkipPathGlobs);
            matchedAny = true;
          }
          if (nextCh === "/" && !(ch === ":" && isDoubleSlash)) {
            if (!matchedAny || !isDoubleSlash) {
              const ref = token.slice(k);
              if (ref && (!/^\/\/[^\s"'`()<>[\]{},;]*$/.test(ref) || !matchedAny)) {
                pushMatch(ref, m.start + k, m.tokenEnd, false, shouldSkipPathGlobs);
              }
            }
          }
        }
      }

      matches.sort((a, b) => a.start - b.start || b.tokenEnd - a.tokenEnd);

      const HARD_STOP_RE = /["'`()<>[\]{},;]/g;
      const LABELED_REF_PREFIX_RE = /(?:^|[\s"'`(=;,[\]{}<>|@&!?#+$*^\\-])(?:path|uri|url):$/i;
      const MAX_INNER_SPLITS_PER_TOKEN = 16;
      const MAX_TRAILING_SPACE_SPLITS = 32;

      const findFirstMatchAtOrAfter = (pos: number): number => {
        let lo = 0;
        let hi = matches.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if ((matches[mid]?.start ?? 0) < pos) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };

      const computeTrimmedBoundary = (mStart: number, candidateStart: number): number => {
        let end = candidateStart;
        const beforeOther = line.slice(mStart, end);
        const labelMatch = /(?:path|uri|url):$/i.exec(beforeOther);
        if (labelMatch && LABELED_REF_PREFIX_RE.test(beforeOther)) {
          end -= labelMatch[0].length;
        }
        return end;
      };

      let tokenGroupEnd = 0;
      let tokenGroupStartIdx = 0;
      for (let i = 0; i < matches.length; i += 1) {
        const m = matches[i];
        if (!m) continue;
        if (m.start >= tokenGroupEnd) {
          tokenGroupStartIdx = i;
          tokenGroupEnd = m.tokenEnd;
        } else if (m.tokenEnd > tokenGroupEnd) {
          tokenGroupEnd = m.tokenEnd;
        }
        if (m.isUrl) continue;

        let boundEnd = line.length;
        const afterIdx = findFirstMatchAtOrAfter(m.tokenEnd);
        const nextMatch = afterIdx < matches.length ? matches[afterIdx] : undefined;
        if (nextMatch) {
          const candidateEnd = computeTrimmedBoundary(m.start, nextMatch.start);
          if (candidateEnd < boundEnd) {
            boundEnd = candidateEnd;
          }
        }

        // Count inner matches within [m.start, m.tokenEnd): those after this one that start
        // before its end, up to the first that starts at or after it (`afterIdx`, found by
        // halving: `matches` is sorted by start). Counting them one by one for every match
        // of a dense token made a long one cost the square of its length.
        const innerEndIdx = Math.max(i + 1, afterIdx);
        const innerCount = innerEndIdx - (i + 1);
        const isFirstInDenseGroup = i === tokenGroupStartIdx;

        if (innerCount <= MAX_INNER_SPLITS_PER_TOKEN) {
          for (let j = i + 1; j < innerEndIdx; j += 1) {
            const other = matches[j];
            if (!other || other.start <= m.start) continue;
            const subEnd = computeTrimmedBoundary(m.start, other.start);
            const sub = line.slice(m.start, subEnd).trim();
            if (sub && !/^file:(?:\/\/|[\\/])?$/i.test(sub)) {
              addPathVariant(sub, Boolean(other.skipPathGlobs));
            }
          }
        } else {
          // Dense delimiter token (e.g. `:/a`.repeat(1000)): avoid O(n^2) full-suffix/pair expansion.
          // Emit the full token once (on its first match) and only each single-segment slice [m.start, next.start).
          const nextInner = matches[i + 1];
          if (nextInner && nextInner.start > m.start && nextInner.start < m.tokenEnd) {
            const subEnd = computeTrimmedBoundary(m.start, nextInner.start);
            const sub = line.slice(m.start, subEnd).trim();
            if (sub && !/^file:(?:\/\/|[\\/])?$/i.test(sub)) {
              addPathVariant(sub, Boolean(nextInner.skipPathGlobs));
            }
          }
          if (!isFirstInDenseGroup) {
            continue;
          }
        }

        const envPrefixMatch = /^\$\{env:[A-Za-z0-9_]+\}/i.exec(line.slice(m.start));
        HARD_STOP_RE.lastIndex = m.start + (envPrefixMatch ? envPrefixMatch[0].length : 0);
        const stopMatch = HARD_STOP_RE.exec(line);
        if (stopMatch && stopMatch.index < boundEnd) {
          boundEnd = stopMatch.index;
        }
        if (boundEnd > m.tokenEnd) {
          const span = line.slice(m.start, boundEnd).trim();
          const stripped =
            boundEnd < line.length
              ? span
                  .replace(
                    /(?:\s+(?:and|or|to|from|into|onto|with|via|for|of|in|on|at|vs|->|=>|[-–—&|]+))+\s*$/i,
                    "",
                  )
                  .trim()
              : span;
          const tokenSkipPathGlobs = m.skipPathGlobs || stripped.length > m.ref.length;
          addPathVariant(m.ref, tokenSkipPathGlobs);
          if (span) {
            addPathVariant(span, m.skipPathGlobs);
            if (stripped && stripped !== span) {
              addPathVariant(stripped, m.skipPathGlobs);
            }
          }
          let spaceSplits = 0;
          for (let idx = boundEnd - 1; idx > m.tokenEnd && spaceSplits < MAX_TRAILING_SPACE_SPLITS; idx -= 1) {
            if (/\s/.test(line[idx] ?? "") && !/\s/.test(line[idx - 1] ?? "")) {
              spaceSplits += 1;
              const prefix = line.slice(m.start, idx).trim();
              if (prefix && prefix.length > m.tokenEnd - m.start) {
                const restAfterPrefix = line.slice(idx, boundEnd);
                const prefixTruncatesDir = /[\\/]/.test(restAfterPrefix);
                addPathVariant(prefix, m.skipPathGlobs || prefixTruncatesDir);
              }
            }
          }
        } else {
          addPathVariant(m.ref, m.skipPathGlobs);
        }
      }
    }
  };

  for (const rawTag of memory.tags ?? []) {
    const trimmed = rawTag.trim();
    if (!trimmed) continue;
    const prefixNorm = normalizeEncodedUrlPrefixesInText(trimmed);
    const decoded = safePercentDecode(trimmed);
    const decodedNonWs = safePercentDecodeNonWs(trimmed);
    const decodedNonWsNorm = normalizeEncodedUrlPrefixesInText(decodedNonWs);
    const tagVariants = [trimmed];
    if (prefixNorm !== trimmed) tagVariants.push(prefixNorm);
    if (decodedNonWs !== trimmed && decodedNonWs !== prefixNorm) tagVariants.push(decodedNonWs);
    if (
      decodedNonWsNorm !== trimmed &&
      decodedNonWsNorm !== prefixNorm &&
      decodedNonWsNorm !== decodedNonWs
    ) {
      tagVariants.push(decodedNonWsNorm);
    }
    if (decoded !== trimmed && decoded !== decodedNonWs && decoded !== prefixNorm) {
      tagVariants.push(decoded);
    }
    const rawLower = trimmed.toLowerCase();
    const rawUriPayload = rawLower.startsWith("uri:") ? trimmed.slice(4).trim() : "";
    const rawWasUrl =
      (rawLower.startsWith("uri:") && isFileOrUrlToken(rawUriPayload) === "url") ||
      (!rawLower.startsWith("app:") &&
        !rawLower.startsWith("path:") &&
        !rawLower.startsWith("url:") &&
        !rawLower.startsWith("uri:") &&
        isFileOrUrlToken(trimmed) === "url");
    for (const tag of tagVariants) {
      const lower = tag.toLowerCase();
      if (lower.startsWith("app:")) continue;
      if (lower.startsWith("path:")) {
        const payload = tag.slice(5);
        addPathVariant(payload);
        extractRefsFromText(payload);
        continue;
      }
      if (lower.startsWith("uri:")) {
        const payload = tag.slice(4).trim();
        const normUriFile = normalizeFileUriCandidate(payload);
        if (normUriFile) {
          addPathVariant(normUriFile);
          extractRefsFromText(normUriFile);
          continue;
        }
        const isUrlPayload = isFileOrUrlToken(payload) === "url";
        if (isUrlPayload) {
          add(payload, true);
          extractRefsFromText(payload);
        } else if (!rawWasUrl) {
          addPathVariant(payload);
          extractRefsFromText(payload);
        }
        continue;
      }
      if (lower.startsWith("url:")) {
        const payload = tag.slice(4).trim();
        const normUrlFile = normalizeFileUriCandidate(payload);
        if (normUrlFile) {
          addPathVariant(normUrlFile);
          extractRefsFromText(normUrlFile);
        } else {
          add(payload, true);
          extractRefsFromText(payload);
        }
        continue;
      }
      const normBareTagFile = normalizeFileUriCandidate(tag);
      if (normBareTagFile) {
        addPathVariant(normBareTagFile);
        extractRefsFromText(normBareTagFile);
      } else if (isFileOrUrlToken(tag) === "url") {
        add(tag, true);
        extractRefsFromText(tag);
      } else if (!rawWasUrl) {
        if (FILE_URI_PREFIX_RE.test(tag)) {
          addPathVariant(tag);
        } else if (
          WINDOWS_ENV_PATH_PREFIX_RE.test(tag) ||
          tag.startsWith("/") ||
          tag === "~" ||
          tag.startsWith("~/") ||
          tag.startsWith("~\\") ||
          /^[A-Za-z]:(?:[\\/]|~(?:[\\/]|$))/.test(tag)
        ) {
          addPathVariant(tag);
        }
        extractRefsFromText(tag);
      }
    }
  }

  const rawExcerpt = memory.sourceExcerpt?.trim();
  if (rawExcerpt) {
    const directNormFile = normalizeFileUriCandidate(rawExcerpt);
    if (directNormFile) {
      addPathVariant(directNormFile);
      extractRefsFromText(directNormFile);
    } else {
      const prefixNormExcerpt = normalizeEncodedUrlPrefixesInText(rawExcerpt);
      const decodedExcerpt = safePercentDecode(rawExcerpt);
      const decodedExcerptNonWs = safePercentDecodeNonWs(rawExcerpt);
      const decodedExcerptNonWsNorm = normalizeEncodedUrlPrefixesInText(decodedExcerptNonWs);
      const excerptVariants = [rawExcerpt];
      if (prefixNormExcerpt !== rawExcerpt) excerptVariants.push(prefixNormExcerpt);
      if (decodedExcerptNonWs !== rawExcerpt && decodedExcerptNonWs !== prefixNormExcerpt) {
        excerptVariants.push(decodedExcerptNonWs);
      }
      if (
        decodedExcerptNonWsNorm !== rawExcerpt &&
        decodedExcerptNonWsNorm !== prefixNormExcerpt &&
        decodedExcerptNonWsNorm !== decodedExcerptNonWs
      ) {
        excerptVariants.push(decodedExcerptNonWsNorm);
      }
      if (
        decodedExcerpt !== rawExcerpt &&
        decodedExcerpt !== decodedExcerptNonWs &&
        decodedExcerpt !== prefixNormExcerpt
      ) {
        excerptVariants.push(decodedExcerpt);
      }
      const rawExcerptWasUrl = isFileOrUrlToken(rawExcerpt) === "url";
      for (const excerpt of excerptVariants) {
        const normExcerptFile = normalizeFileUriCandidate(excerpt);
        if (normExcerptFile) {
          addPathVariant(normExcerptFile);
          extractRefsFromText(normExcerptFile);
        } else if (isFileOrUrlToken(excerpt) === "url") {
          add(excerpt, true);
          extractRefsFromText(excerpt);
        } else if (!rawExcerptWasUrl) {
          if (
            FILE_URI_PREFIX_RE.test(excerpt) ||
            WINDOWS_ENV_PATH_PREFIX_RE.test(excerpt) ||
            /^(?:\/|~(?:[\\/]|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(excerpt)
          ) {
            addPathVariant(excerpt);
          }
          extractRefsFromText(excerpt);
        }
      }
    }
  }

  return refs;
}
