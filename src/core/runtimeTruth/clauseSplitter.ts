import {
  KNOWN_SERVICE_NAMES_PATTERN,
  saysItFailed,
  SERVICE_NOUN_PATTERN,
  straightApostrophes,
} from "./claimPatterns.ts";
import type { AssertionClause } from "./types.ts";

const CLAUSE_PAST_ACTION_VERBS =
  String.raw`(?:saved|wrote|written|edited|updated|created|patched|modified|deleted|removed|erased|wiped|unlinked|restarted|reloaded|started|stopped|halted|killed|shut\s+down|sent|delivered|dispatched|posted|forwarded|emailed|messaged|texted|dmed|dm'd|slacked|scheduled|built|compiled|ran|executed|deployed|published|released|shipped|installed|committed|pushed|checked|inspected|scanned|managed|got|forgotten|forgot|passed|succeeded|failed|fixed|repaired|resolved|stored|noted|logged|recorded|remembered|cleared|turned|switched|paused|resumed|un-?paused|skipped|muted|un-?muted|canceled|cancelled|dismissed|enabled|disabled|toggled|adjusted|raised|lowered)`;

const CLAUSE_NOUN_PREDICATE_FOLLOW =
  String.raw`(?:'s\b|'re\b|'ve\b|\s+(?:is|are|was|were|has|have|had|got|did|didn't|doesn't|couldn't|wasn't|weren't|hasn't|haven't|isn't|aren't|passed|failed|failing|succeeded|finished|completed|broke|crashed|ran|saved|written|deleted|removed|sent|restarted|started|stopped|reloaded|deployed|committed|pushed|set|done|went|remains?)\b)`;

const CLAUSE_CONJ_FOLLOW_SUBJECT =
  String.raw`(?:(?:just|already|now|also|still|never|cleanly|safely|successfully|quickly)\s+)?(?:i(?:'ve|'m|'d|'ll|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|we(?:'ve|'m|'d|'re|'ll|\s)|you(?:'ve|'d|'re|'ll|\s)|they(?:'ve|'d|'re|'ll|\s)|he(?:'s|'d|'ll|\s)|she(?:'s|'d|'ll|\s)|it(?:'s|'d|'ll|\s)|that(?:'s|'d|'ll|\s)|this(?:'s|\s)|all(?:'s|\s)|everything(?:'s|\s)|the\s+|my\s+|your\s+|our\s+|their\s+|a\s+|an\s+|${KNOWN_SERVICE_NAMES_PATTERN}(?:'s|\b)|(?:note|file|email|mail|message|reply|sms|reminder|timer|alarm|build|service|server|daemon|container|worker|command|script|test|change|app)s?(?:'s|\b)|\d|no\b|not\b|nothing\b|none\b|did\s+not\b|didn't\b|do\s+not\b|don't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|was\s+not\b|wasn't\b|were\s+not\b|weren't\b|should\b|would\b|could\b|can\b|shall\b|${CLAUSE_PAST_ACTION_VERBS}\b|(?:read|set|added)\b)`;

// Keep bare `, plus <target>` / `, besides <target>` intact for multi-target lists
// (`"I restarted Redis, plus nginx."`) while splitting full clauses (`", plus I couldn't..."`).
const CLAUSE_ADDITIVE_CLAUSE_FOLLOW =
  String.raw`(?:i(?:'ve|'m|'d|'ll|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|we(?:'ve|'m|'d|\s)|they(?:'ve|'re|\s)|it(?:'s|\s)|that(?:'s|\s)|not\b|never\b|no\b|did\s+not\b|didn't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|${CLAUSE_PAST_ACTION_VERBS}\b|(?:the|your|my|our)\s+(?:[\w.-]+\s+){0,3}(?:file|files|note|notes|email|mail|message|build|tests?|command|${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW})`;

export const CLAUSE_CONTRASTIVE_AFTER_COMMA_RE = new RegExp(
  String.raw`^(?:but|however|even\s+though|though|although|yet|so|while|whereas|except|instead|otherwise|unfortunately|sadly|regrettably|alas|actually|anyway|meanwhile|also|still|only|next|afterwards|nevertheless|nonetheless|not|never|no|none|nothing|unable|without|failed|failing|refused|declined|error)\b|^(?:besides|plus)\s+${CLAUSE_ADDITIVE_CLAUSE_FOLLOW}`,
  "i",
);

export const CLAUSE_CONTRASTIVE_NO_COMMA_RE = new RegExp(
  String.raw`^(?:but|however|even\s+though|although|whereas)\b|^(?:so|yet|while|though)\s+${CLAUSE_CONJ_FOLLOW_SUBJECT}`,
  "i",
);

/** A question mark, and after it nothing but marks and blanks. The time grows with the length only. */
export function endsAsQuestion(sentence: string): boolean {
  return /[?？]/.test(/(?<=[\p{L}\p{N}]|^)[^\p{L}\p{N}]+$/u.exec(sentence)?.[0] ?? "");
}

const CLAUSE_QUESTION_AFTER_COMMA_RE =
  /^(?:should|would|could|can|shall|will|may|might|do|does|did|don't|didn't|won't|wouldn't|can't|couldn't|shouldn't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|want\s+me\s+to|need\s+me\s+to|ready\s+to)\b|^(?:right|okay|ok|alright|huh|yes|no|cool|good)\s*[?？]/i;

const CLAUSE_TRAILING_QUESTION_AFTER_COMMA_RE =
  /^(?:is|are|was|were|have|has|had|what(?:'s)?|when(?:'s)?|where(?:'s)?|who(?:'s)?|why|how(?:'s)?|which|you\b|your\b|let\s+me\b|please\b|mind\b|care\b|fancy\b|feel\s+like\b|maybe\b|perhaps\b|just\b|tell\s+me\b|thoughts?\b|anything\s+else|sound\s+good|make\s+sense|fair\s+enough|all\s+good)\b/i;

// Recognizes comma-separated noun/recipient/file enumeration items inside a sentence ending in `?`
// (e.g. `, Bob, and Carol`, `, and Carol`, `, bob@example.com the note`, `, b.md`) so declarative
// trailing-question comma splices (`"I saved the note, you want me to send it?"`) split cleanly
// without fragmenting multi-recipient or multi-file lists.
const QUESTION_LIST_CONTINUATION_RE =
  /^(?:and\s+(?![a-z]+\s+(?:i\b|you\b|we\b|they\b|it\b|the\b|a\b|an\b|to\b))["'`([<]*[@#]?[\w./\\@%+-]+["'`)\]>]*(?:\s+(?:an?\s+|the\s+|your\s+|my\s+)?(?:email|mail|message|reply|sms|text|note|file)\b)?(?=$|[?？,.\s])|["'`([<]*[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}["'`)\]>]*|["'`([<]*[@#]?[A-Za-z0-9._\\/-]+["'`)\]>]*\s*,\s*(?:and\s+)?)/i;

export const CLAUSE_SUBJECT_OR_ASSERTION_AFTER_COMMA_RE = new RegExp(
  String.raw`^(?:i(?:'ve|'m|'d|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|(?:it|that|this|all|everything)'s\b|(?:${KNOWN_SERVICE_NAMES_PATTERN}|note|file|email|mail|message|reply|sms|reminder|timer|alarm|build|${SERVICE_NOUN_PATTERN})(?:'s\b|\s+(?:is|are|was|were|has\s+been|have\s+been)\b)|(?:the|your|my|that|this|all)\s+(?:[\w.-]+\s+){0,3}(?:file|files|note|notes|email|mail|message|reply|sms|reminder|timer|alarm|build|tests?|test\s+suite|command|${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW}|\d+\s+(?:(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|files?)\b|(?:passed|failed|failing|failures?)\b)|(?:just|already|now|also|still|never|cleanly|safely|successfully|quickly)\s+${CLAUSE_PAST_ACTION_VERBS}\b|${CLAUSE_PAST_ACTION_VERBS}\b)`,
  "i",
);

export const CLAUSE_AFTER_COORD_RE = new RegExp(
  String.raw`^(?:and\s+then|then)\s+${CLAUSE_CONJ_FOLLOW_SUBJECT}|^and\s+(?:(?:just|already|now|also|still|never|cleanly|safely|successfully|quickly)\s+)?(?:i(?:'ve|'m|'d|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|we(?:'ve|'m|'d|\s)|(?:it|that|this|all|everything)(?:'s\b|\s+(?:is|was|has|failed|passed|succeeded)\b)|they\s+(?:failed|passed|succeeded|were|are|have)\b|did\s+not\b|didn't\b|do\s+not\b|don't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|was\s+not\b|wasn't\b|were\s+not\b|weren't\b|unable\b|refused\b|declined\b|all\s+\d*\s*(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?\b|passed\b)|\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|files?)\b|(?:passed|failed|failing|failures?)\b)|(?:the|your|my|that|this)\s+(?:[\w.-]+\s+){0,3}(?:file|files|note|notes|email|mail|message|reply|sms|reminder|timer|alarm|build|tests?|test\s+suite|command|${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW}|(?:${KNOWN_SERVICE_NAMES_PATTERN}|note|file|email|mail|message|reply|sms|reminder|timer|alarm|build|${SERVICE_NOUN_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW}|${CLAUSE_PAST_ACTION_VERBS}\b|(?:read|set|added)\b|should\b|would\b|could\b|can\b|shall\b|want\s+me\s+to\b)`,
  "i",
);

const CLAUSE_OR_QUESTION_AFTER_COMMA_RE =
  /^or\s+(?:should|would|could|can|shall|will|do|does|did|want|have|has|is|are|was|were|i(?:'ve|'m|'d|\s)|astra\b|ai-chan\b)/i;

export const COORD_NEW_SUBJECT_RE = new RegExp(
  String.raw`^(?:and(?:\s+then)?|then)\s+(?:i(?:'ve|'m|'d|\s)|we(?:'ve|'m|'d|\s)|astra\b|ai-chan\b|the\b|your\b|my\b|that(?:'s|\b)|this(?:'s|\b)|it(?:'s|\b)|all(?:'s|\b)|everything(?:'s|\b)|they\b|${KNOWN_SERVICE_NAMES_PATTERN}(?:'s|\b)|\d|did\s+not\b|didn't\b|do\s+not\b|don't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|was\s+not\b|wasn't\b|were\s+not\b|weren't\b|should\b|would\b|could\b|can\b|shall\b)`,
  "i",
);

// Only perfect/adverbial auxiliaries (`haven't`, `hasn't`, `hadn't`, `never`) can share scope
// over a bare `and <past-participle>` ("I haven't saved notes.md and deleted config.json.").
// Modals/do-support (`couldn't`, `didn't`, `cannot`) take base verbs, never past-tense verbs.
const SHARED_AUX_NEGATION_RE =
  /\b(?:haven't|have\s+not|hasn't|has\s+not|hadn't|had\s+not|never)\b/i;

const INTERROGATIVE_CLAUSE_START_RE =
  /^(?:(?:and|but|or|so|yet|however|though|although)\s+)?(?:have\s+(?:i|you|we|they)|has\s+(?:astra|ai-chan|it|he|she)|had\s+(?:i|you|we)|did\b|do\b|does\b|was\b|were\b|is\b|are\b|can\b|could\b|should\b|would\b|will\b|shall\b|may\b|might\b|what\b|why\b|how\b|when\b|where\b|who\b|which\b|whether\b|want\s+me\s+to\b)/i;

const ZH_COMMA_CLAUSE_START_RE =
  /^(?:但|但是|不过|可是|然而|却|虽然|尽管|只是|就是|要不要|需要我|可以帮|应该|要|是否|我|阿斯特拉|已经|已)/;

const JA_COMMA_CLAUSE_START_RE = /^(?:でも|しかし|ただし|けど|けれど|でしょうか|ましょうか|ますか)/;
const JA_CONTRAST_BEFORE_COMMA_RE = /(?:が|けど|けれど|けれども|のに)$/;

/**
 * Splits a single sentence into independent assertion clauses in linear time BEFORE evaluating
 * negation or question exemptions (`P1-1`), while preserving URLs, file paths, filenames,
 * decimal/thousands-formatted numbers, and noun/recipient lists.
 */
export function splitAssertionClauses(rawSentence: string): AssertionClause[] {
  const norm = straightApostrophes(rawSentence);
  const n = norm.length;
  const sentenceEndsQuestion = /[?？]\s*["'”’」』)\]]*$/.test(norm.trim());

  // Identify URL ranges so punctuation inside URLs never triggers a clause split.
  const urlRanges: [number, number][] = [];
  const urlRe = /\bhttps?:\/\/[^\s"'<>]+/gi;
  let um: RegExpExecArray | null;
  while ((um = urlRe.exec(norm)) !== null) {
    urlRanges.push([um.index, um.index + um[0].length]);
  }
  let urlIdx = 0;
  const insideUrl = (pos: number): boolean => {
    while (urlIdx < urlRanges.length && (urlRanges[urlIdx]?.[1] ?? 0) <= pos) {
      urlIdx += 1;
    }
    const cur = urlRanges[urlIdx];
    return cur !== undefined && pos >= cur[0] && pos < cur[1];
  };

  // Precompute matching `(` -> `)` and `（` -> `）` pairs in one O(n) stack pass so
  // parenthetical clauses (`"I saved the note (couldn't send the email)."`) split in O(n)
  // without ever splitting single-token parenthesized names/emails (`to (Bob)`).
  const parenCloseMap = new Map<number, number>();
  if (norm.includes("(") || norm.includes("（")) {
    const asciiStack: number[] = [];
    const cjkStack: number[] = [];
    for (let k = 0; k < n; k += 1) {
      const c = norm[k];
      if (c === "(") asciiStack.push(k);
      else if (c === ")" && asciiStack.length > 0) {
        const openAt = asciiStack.pop();
        if (openAt !== undefined) parenCloseMap.set(openAt, k);
      } else if (c === "（") cjkStack.push(k);
      else if (c === "）" && cjkStack.length > 0) {
        const openAt = cjkStack.pop();
        if (openAt !== undefined) parenCloseMap.set(openAt, k);
      }
    }
  }
  const splitCloseParens = new Set<number>();

  const rawBounds: { start: number; end: number }[] = [];
  let segStart = 0;
  let lastNonWsChar = "";

  const pushClause = (rawEnd: number, nextStart: number): void => {
    let s = segStart;
    let e = rawEnd;
    while (s < e && /\s/.test(norm[s] ?? "")) s += 1;
    while (e > s && /\s/.test(norm[e - 1] ?? "")) e -= 1;
    if (e > s) {
      rawBounds.push({ start: s, end: e });
    }
    segStart = nextStart;
  };

  for (let i = 0; i < n; i += 1) {
    if (insideUrl(i)) {
      if (!/\s/.test(norm[i] ?? "")) lastNonWsChar = norm[i] ?? "";
      continue;
    }
    const ch = norm[i] ?? "";

    // 0. Closing paren of a split parenthetical clause.
    if ((ch === ")" || ch === "）") && splitCloseParens.has(i)) {
      pushClause(i, i + 1);
      lastNonWsChar = ch;
      continue;
    }

    // 0b. Opening paren of a multi-word or failure/question parenthetical clause
    //     (never splitting single-token parenthesized recipient names/emails like `to (Bob)`).
    if (ch === "(" || ch === "（") {
      const closeAt = parenCloseMap.get(i);
      const previewEnd = closeAt !== undefined ? Math.min(closeAt, i + 1 + 128) : Math.min(n, i + 1 + 128);
      const inner = norm.slice(i + 1, previewEnd).trim();
      const beforeStart = Math.max(segStart, i - 16);
      const beforeParen = norm.slice(beforeStart, i);
      const isRecipientParen =
        /\bto\s+$/i.test(beforeParen) &&
        closeAt !== undefined &&
        !saysItFailed(inner) &&
        !/[?？]$/.test(inner);
      const isClauseParen =
        inner.length > 0 &&
        !isRecipientParen &&
        (/\s/.test(inner) ||
          /[\u3000-\u9fff\u3040-\u30ff]{3,}/.test(inner) ||
          saysItFailed(inner) ||
          /[?？]$/.test(inner));
      if (isClauseParen) {
        pushClause(i, i + 1);
        if (closeAt !== undefined) splitCloseParens.add(closeAt);
        lastNonWsChar = ch;
        continue;
      }
    }

    // 1. Semicolons and em/en dashes are hard clause boundaries.
    if (ch === ";" || ch === "；" || ch === "—" || ch === "–") {
      pushClause(i, i + 1);
      lastNonWsChar = ch;
      continue;
    }

    // 2. Spaced ASCII dash ` - ` and double-hyphen ` -- ` (never splitting arithmetic `37 - 23`,
    //    hyphenated words `dry-run`, or CLI flags `-rf` / `--lora`).
    if (ch === "-" && i > 0 && /\s/.test(norm[i - 1] ?? "")) {
      const isDouble = norm[i + 1] === "-" && i + 2 < n && /\s/.test(norm[i + 2] ?? "");
      const isSingleSpaced = !isDouble && i + 1 < n && /\s/.test(norm[i + 1] ?? "");
      if (isDouble || isSingleSpaced) {
        let afterWs = isDouble ? i + 2 : i + 1;
        while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
        const nextNonWs = afterWs < n ? (norm[afterWs] ?? "") : "";
        const isArithmetic = isSingleSpaced && /\d/.test(lastNonWsChar) && /\d/.test(nextNonWs);
        if (!isArithmetic) {
          pushClause(i, afterWs);
          i = afterWs - 1;
          lastNonWsChar = ch;
          continue;
        }
      }
    }

    // 3. CJK clause commas (contrastive / question boundaries).
    if (ch === "，") {
      let afterWs = i + 1;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      const ahead = norm.slice(afterWs, afterWs + 32);
      if (ZH_COMMA_CLAUSE_START_RE.test(ahead) || sentenceEndsQuestion) {
        pushClause(i, afterWs);
        i = afterWs - 1;
      }
      lastNonWsChar = ch;
      continue;
    }
    if (ch === "、") {
      let afterWs = i + 1;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      const ahead = norm.slice(afterWs, afterWs + 32);
      const before = norm.slice(segStart, i).trim();
      if (JA_CONTRAST_BEFORE_COMMA_RE.test(before) || JA_COMMA_CLAUSE_START_RE.test(ahead)) {
        pushClause(i, afterWs);
        i = afterWs - 1;
      }
      lastNonWsChar = ch;
      continue;
    }

    // 4. Comma followed by whitespace (never splitting numbers like `1,234` or paths like `/a/b,c.md`).
    if (ch === "," && i + 1 < n && /\s/.test(norm[i + 1] ?? "")) {
      let afterWs = i + 1;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      if (afterWs < n) {
        const ahead = norm.slice(afterWs, afterWs + 96);
        const beforeComma = norm.slice(segStart, i).trim();
        const isDeclarativeTrailingQuestionSplice =
          sentenceEndsQuestion &&
          beforeComma.length > 0 &&
          !INTERROGATIVE_CLAUSE_START_RE.test(beforeComma) &&
          !QUESTION_LIST_CONTINUATION_RE.test(ahead);
        if (
          CLAUSE_CONTRASTIVE_AFTER_COMMA_RE.test(ahead) ||
          CLAUSE_QUESTION_AFTER_COMMA_RE.test(ahead) ||
          (sentenceEndsQuestion && CLAUSE_TRAILING_QUESTION_AFTER_COMMA_RE.test(ahead)) ||
          isDeclarativeTrailingQuestionSplice ||
          CLAUSE_AFTER_COORD_RE.test(ahead) ||
          CLAUSE_OR_QUESTION_AFTER_COMMA_RE.test(ahead) ||
          CLAUSE_SUBJECT_OR_ASSERTION_AFTER_COMMA_RE.test(ahead)
        ) {
          pushClause(i, afterWs);
          i = afterWs - 1;
        }
      }
      lastNonWsChar = ch;
      continue;
    }

    // 5. Unpunctuated whitespace before explicit contrastive or predicate-coordinating conjunctions.
    if (/\s/.test(ch) && i > segStart && !/\s/.test(norm[i - 1] ?? "")) {
      let afterWs = i;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      if (afterWs < n) {
        const ahead = norm.slice(afterWs, afterWs + 96);
        if (CLAUSE_CONTRASTIVE_NO_COMMA_RE.test(ahead)) {
          pushClause(i, afterWs);
          i = afterWs - 1;
          continue;
        }
        if (CLAUSE_AFTER_COORD_RE.test(ahead)) {
          const prevClause = norm.slice(segStart, i);
          // Keep compound `"and then ..."` together as one clause instead of splitting `"and"` from `"then"`.
          if (prevClause.trim().toLowerCase() === "and" && /^then\b/i.test(ahead)) {
            continue;
          }
          // Preserve shared auxiliary negation across bare `and` without a new subject
          // (e.g. "I haven't saved notes.md and deleted config.json.").
          const sharesNegation =
            SHARED_AUX_NEGATION_RE.test(prevClause) && !COORD_NEW_SUBJECT_RE.test(ahead);
          if (!sharesNegation) {
            pushClause(i, afterWs);
            i = afterWs - 1;
          }
        }
      }
      continue;
    }

    if (!/\s/.test(ch)) {
      lastNonWsChar = ch;
    }
  }

  if (segStart < n) {
    pushClause(n, n);
  }

  return rawBounds.map(({ start, end }) => {
    const text = rawSentence.slice(start, end);
    const trimmedNorm = straightApostrophes(text).trim();
    const isQuestion =
      /[?？]\s*["'”’」』)\]]*$/.test(trimmedNorm) ||
      (sentenceEndsQuestion && INTERROGATIVE_CLAUSE_START_RE.test(trimmedNorm));
    return { text, start, end, isQuestion };
  });
}
