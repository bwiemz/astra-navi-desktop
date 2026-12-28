import {
  MULTI_TARGET_CONJ_SPLIT_RE,
  NUMBER_OR_CARDINAL_PATTERN,
  PASSIVE_AUX_OPTIONAL,
  PASSIVE_AUX_REQUIRED,
} from "./claimPatterns.ts";
import { EMAIL_ADDR_RE, FILE_EXT_END_RE } from "./receiptTargets.ts";
import type { ClaimCountExpectation, ClaimCountMetric, CompletionClaimKind } from "./types.ts";

const NON_RECIPIENT_DIRECT_OBJECTS = new Set([
  "the",
  "a",
  "an",
  "it",
  "that",
  "this",
  "them",
  "my",
  "your",
  "her",
  "his",
  "our",
  "their",
  "all",
  "new",
  "quick",
  "short",
  "final",
  "updated",
  "urgent",
  "important",
  "confirmation",
  "reminder",
  "email",
  "mail",
  "message",
  "reply",
  "sms",
  "text",
  "report",
  "update",
  "file",
  "note",
  "link",
  "copy",
  "summary",
  "draft",
  "notification",
  "out",
  "over",
  "back",
  "off",
  "both",
  "multiple",
  "several",
  "every",
  "each",
  "recipients",
  "recipient",
  "contacts",
  "everyone",
  "everybody",
  "people",
]);

const NON_RECIPIENT_TO_WORDS = new Set([
  "confirm",
  "check",
  "verify",
  "ask",
  "tell",
  "let",
  "notify",
  "remind",
  "update",
  "say",
  "inform",
  "follow",
  "schedule",
  "explain",
  "share",
  "request",
  "clarify",
  "report",
  "see",
  "make",
  "get",
  "be",
  "do",
  "have",
  "keep",
  "send",
  "discuss",
  "review",
  "approve",
  "cancel",
  "reschedule",
  "thank",
  "invite",
  "welcome",
  "coordinate",
  "finalize",
  "resolve",
  "fix",
  "test",
  "run",
  "start",
  "stop",
  "restart",
  "save",
  "delete",
  "remove",
  "paste",
  "work",
  "help",
  "ensure",
  "prevent",
  "avoid",
  "complete",
  "finish",
  "close",
  "open",
  "read",
  "write",
  "add",
  "set",
  "give",
  "take",
  "show",
  "bring",
  "find",
  "look",
  "go",
  "come",
  "try",
  "use",
  "plan",
  "prepare",
  "handle",
  "address",
  "answer",
  "reply",
  "respond",
  "proceed",
  "continue",
  "begin",
  "end",
  "wait",
  "stay",
  "leave",
  "move",
  "change",
  "switch",
  "turn",
  "put",
  "place",
  "hold",
  "pass",
  "build",
  "deploy",
  "install",
  "create",
  "edit",
  "log",
  "note",
  "record",
  "store",
  "remember",
  "forget",
  "clear",
  "clean",
  "reset",
  "sync",
  "push",
  "pull",
  "merge",
  "commit",
  "back",
  "here",
  "there",
  "now",
  "today",
  "tomorrow",
  "yesterday",
  "it",
  "that",
  "this",
  "them",
  "meeting",
  "call",
  "event",
  "thread",
  "conversation",
  "discussion",
  "topic",
  "issue",
  "question",
  "problem",
  "error",
  "bug",
  "file",
  "folder",
  "directory",
  "disk",
  "clipboard",
  "screen",
  "draft",
  "drafts",
  "inbox",
  "queue",
]);

function pushCleanedClaimRecipient(out: Set<string>, raw: string): void {
  const stripped = raw
    .trim()
    .replace(/^["'`(<[{]+|["'`>),.;:!?\]]+$/g, "")
    .replace(/\s+/g, " ");
  if (!stripped) return;
  if (/[/\\]/.test(stripped)) return;
  if (stripped.includes("@") && !stripped.startsWith("@")) {
    out.add(stripped.toLowerCase());
    return;
  }
  if (FILE_EXT_END_RE.test(stripped)) return;
  const withoutPossessive = stripped
    .replace(/^(?:the|my|your|our|her|his|a|an)\s+/i, "")
    .trim();
  if (!withoutPossessive) return;
  const lower = withoutPossessive.toLowerCase();
  const firstWord = lower.replace(/^[@#]/, "").split(/\s+/)[0] ?? "";
  if (!firstWord || NON_RECIPIENT_TO_WORDS.has(firstWord)) return;
  if (/^\d+$/.test(firstWord)) return;
  out.add(lower);
}

const RECIPIENT_LIST_SPLIT_RE = MULTI_TARGET_CONJ_SPLIT_RE;
const DIRECT_RECIPIENT_TRAILING_OBJECT_RE =
  /\s+(?:the|an?|my|your|our|her|his|this|that|email|mail|message|reply|sms|text|update|report|note|invite|link|file|copy|summary|draft|document)\b[\s\S]*$/i;

function pushRecipientsFromPhrase(
  out: Set<string>,
  phrase: string,
  options: { rejectDirectObjects?: boolean; stripTrailingObject?: boolean } = {},
): void {
  for (const rawPart of phrase.split(RECIPIENT_LIST_SPLIT_RE)) {
    const seg = rawPart.trim();
    if (!seg) continue;
    EMAIL_ADDR_RE.lastIndex = 0;
    let foundEmailInSegment = false;
    let em: RegExpExecArray | null;
    while ((em = EMAIL_ADDR_RE.exec(seg)) !== null) {
      if (em[1]) {
        out.add(em[1].toLowerCase());
        foundEmailInSegment = true;
      }
    }
    if (foundEmailInSegment) continue;
    const cleaned = (
      options.stripTrailingObject
        ? seg.replace(DIRECT_RECIPIENT_TRAILING_OBJECT_RE, "").trim()
        : seg
    ).replace(/^(?:including|such\s+as|especially)\s+/i, "").trim();
    if (!cleaned) continue;
    const firstWord = cleaned
      .toLowerCase()
      .replace(/^["'`(<[{@#-]+/, "")
      .replace(/^(?:the|a|an|my|your)\s+/, "")
      .split(/\s+/)[0] ?? "";
    if (!firstWord) continue;
    if (options.rejectDirectObjects && NON_RECIPIENT_DIRECT_OBJECTS.has(firstWord)) continue;
    if (cleaned.split(/\s+/).length > 3) continue;
    pushCleanedClaimRecipient(out, cleaned);
  }
}

export function extractClaimRecipients(sentence: string): string[] {
  const out = new Set<string>();

  // 1. Direct recipient(s) of `emailed / messaged / texted / dmed / slacked <Recipients>`
  //    Supports single, multi-recipient (`Alice and Bob`, `Alice, Bob, and Carol`, `Alice as well as Bob`),
  //    emails, handles, and quoted/parenthesized names without backtracking.
  const directRe =
    /\b(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+([^\n;!?]{1,120}?)(?=\s+(?:about|regarding|re:|(?<!\b(?:along|together)\s+)with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in(?!\s+addition\s+to\b)|by|via|over|through|using|that|which|who|because|since|(?<!\bas\s+well\s+)as(?!\s+well\s+as\b)|(?<!\bin\s+addition\s+)to|so|but|today|yesterday|now|already|just|earlier|back|again|successfully)\b|[.!?](?:\s|$)|[;:\n]|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = directRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    pushRecipientsFromPhrase(out, phrase, {
      rejectDirectObjects: true,
      stripTrailingObject: true,
    });
  }

  // 2. Indirect object(s): `Sent Bob an email`, `I sent Alice, Bob, and Carol an email`, `I sent bob@example.com an email`
  const indirectRe =
    /\b(?:sent|delivered|dispatched|forwarded)\s+([^\n;!?]{1,120}?)\s+(?:an?\s+|the\s+|your\s+|my\s+|that\s+|this\s+)?(?:(?:quick|short|brief|new|final|updated)\s+)?(?:email|mail|message|reply|sms|text|update|report|notes?|files?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|documents?|details|info)\b/gi;
  while ((m = indirectRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    pushRecipientsFromPhrase(out, phrase, { rejectDirectObjects: true });
  }

  // 3. Prepositional `to <Recipient(s)>`: allow dots inside emails (`alice@example.com`),
  //    quoted/parenthesized/bracketed names (`"Bob"`, `(Bob)`, `[Bob]`, `<bob@example.com>`),
  //    and mixed lists (`alice@example.com and Bob`, `Alice, Bob, and Carol`, `Alice as well as Bob`).
  const toRe =
    /\bto\s+([^\n;!?]{1,120}?)(?='s\s+(?:been\s+)?(?:sent|delivered|dispatched|forwarded)\b|\s+(?:about|regarding|re:|(?<!\b(?:along|together)\s+)with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in(?!\s+addition\s+to\b)|by|via|over|through|using|that|which|who|because|since|(?<!\bas\s+well\s+)as(?!\s+well\s+as\b)|(?<!\bin\s+addition\s+)to|so|but|has|was|is|been|too|also|already|again)\b|[.!?](?:\s|$)|[;:\n]|$)/gi;
  while ((m = toRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    pushRecipientsFromPhrase(out, phrase);
  }

  return [...out];
}

const CARDINAL_WORD_VALUES: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  hundred: 100,
};

function parseCardinalNumberToken(raw: string | undefined): number | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (/^\d+$/.test(clean)) {
    const parsed = Number.parseInt(clean, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (Object.hasOwn(CARDINAL_WORD_VALUES, clean)) {
    return CARDINAL_WORD_VALUES[clean] ?? null;
  }
  const parts = clean.split(/[-\s]+/).filter(Boolean);
  if (parts.length === 2) {
    const a = CARDINAL_WORD_VALUES[parts[0] ?? ""];
    const b = CARDINAL_WORD_VALUES[parts[1] ?? ""];
    if (a !== undefined && b !== undefined) {
      if (b === 100 && a >= 1 && a <= 9) return a * 100;
      if (a >= 20 && a % 10 === 0 && b >= 1 && b <= 9) return a + b;
    }
  }
  return null;
}

const TEST_FILES_PASSED_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+test\s+files?\s+passed\b`,
  "i",
);
const TEST_PASSED_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed\b`,
  "i",
);
const TEST_PASSED_VERB_CLAIM_RE = new RegExp(
  String.raw`\bpassed\s+(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\b`,
  "i",
);
const TEST_BARE_PASSED_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?passed\b`,
  "i",
);
const TEST_FAILED_CLAIM_RE = new RegExp(
  String.raw`\b(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\s+(?:failed|failing)\b`,
  "i",
);
const TEST_FAILURES_CLAIM_RE = new RegExp(
  String.raw`\b(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:test\s+)?failures?\b`,
  "i",
);
const TEST_BARE_FAILED_CLAIM_RE = new RegExp(
  String.raw`\b(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?(?:failed|failing)\b`,
  "i",
);
const TEST_RUN_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:ran|executed|run)\s+(?:all\s+)?(?:the\s+|your\s+|our\s+|my\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)${PASSIVE_AUX_REQUIRED}(?:ran|run|executed)\b`,
  "i",
);

export function extractTestClaimCounts(
  sentence: string,
  options: { allowBareCounts?: boolean } = {},
): ClaimCountExpectation[] {
  const counts: ClaimCountExpectation[] = [];
  const pushCount = (metric: ClaimCountMetric, value: number | null): void => {
    if (value === null || !Number.isFinite(value)) return;
    if (!counts.some((c) => c.metric === metric)) {
      counts.push({ metric, value });
    }
  };
  const tfMatch = TEST_FILES_PASSED_CLAIM_RE.exec(sentence);
  if (tfMatch?.[1]) {
    pushCount("testFilesPassed", parseCardinalNumberToken(tfMatch[1]));
  }
  const tpMatch =
    TEST_PASSED_CLAIM_RE.exec(sentence) ??
    TEST_PASSED_VERB_CLAIM_RE.exec(sentence) ??
    (options.allowBareCounts ? TEST_BARE_PASSED_CLAIM_RE.exec(sentence) : null);
  if (tpMatch?.[1]) {
    pushCount("testsPassed", parseCardinalNumberToken(tpMatch[1]));
    if (tpMatch[2]) {
      pushCount("testsRun", parseCardinalNumberToken(tpMatch[2]));
    }
  }
  const tfFailMatch =
    TEST_FAILED_CLAIM_RE.exec(sentence) ??
    TEST_FAILURES_CLAIM_RE.exec(sentence) ??
    (options.allowBareCounts ? TEST_BARE_FAILED_CLAIM_RE.exec(sentence) : null);
  if (tfFailMatch?.[1]) {
    pushCount("testsFailed", parseCardinalNumberToken(tfFailMatch[1]));
    if (tfFailMatch[2]) {
      pushCount("testsRun", parseCardinalNumberToken(tfFailMatch[2]));
    }
  }
  const runMatch = TEST_RUN_COUNT_CLAIM_RE.exec(sentence);
  const runRaw = runMatch?.[1] ?? runMatch?.[2];
  if (runRaw) {
    pushCount("testsRun", parseCardinalNumberToken(runRaw));
  }
  return counts;
}

export const FILE_DELETE_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:deleted|removed|erased|wiped|unlinked)\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_OPTIONAL}(?:deleted|removed|erased|wiped|unlinked)\b`,
  "i",
);

export function extractFileDeleteClaimCounts(sentence: string): ClaimCountExpectation[] {
  const m = FILE_DELETE_COUNT_CLAIM_RE.exec(sentence);
  const n = parseCardinalNumberToken(m?.[1] ?? m?.[2]);
  return n !== null ? [{ metric: "filesDeleted", value: n }] : [];
}

export const FILE_CREATE_COUNT_CLAIM_RE = new RegExp(
  String.raw`\bcreated\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_OPTIONAL}created\b`,
  "i",
);

export const FILE_WRITE_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:saved|wrote|written|updated|edited|modified)\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_OPTIONAL}(?:saved|written|updated|edited|modified)\b`,
  "i",
);

export function extractFileWriteClaimCounts(sentence: string): ClaimCountExpectation[] {
  const created = FILE_CREATE_COUNT_CLAIM_RE.exec(sentence);
  const createdVal = parseCardinalNumberToken(created?.[1] ?? created?.[2]);
  if (createdVal !== null) {
    return [{ metric: "filesCreated", value: createdVal }];
  }
  const written = FILE_WRITE_COUNT_CLAIM_RE.exec(sentence);
  const writtenVal = parseCardinalNumberToken(written?.[1] ?? written?.[2]);
  return writtenVal !== null ? [{ metric: "filesWritten", value: writtenVal }] : [];
}

const FILE_READ_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:checked|read|inspected|scanned)\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_REQUIRED}(?:checked|read|inspected|scanned)\b`,
  "i",
);

export function extractFileReadClaimCounts(sentence: string): ClaimCountExpectation[] {
  const m = FILE_READ_COUNT_CLAIM_RE.exec(sentence);
  const n = parseCardinalNumberToken(m?.[1] ?? m?.[2]);
  return n !== null ? [{ metric: "filesRead", value: n }] : [];
}

const PLURAL_ENTITY_NOUNS =
  String.raw`(?:files|documents|docs|notes|memories|services|servers|daemons|containers|workers|databases|dbs|emails|messages|replies|texts|notifications|recipients|reminders|timers|alarms|changes|edits|updates|scripts|configs?|backups|packages|dependencies)`;

const SINGULAR_ENTITY_NOUNS =
  String.raw`(?:file|document|doc|note|memory|service|server|daemon|container|worker|database|db|email|message|reply|text|notification|recipient|reminder|timer|alarm|script|config|backup|package|dependency)`;

export const CARDINAL_ENTITY_RE = new RegExp(
  String.raw`\b(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:of\s+(?:the\s+|your\s+|those\s+|these\s+)?)?(?:[a-z][a-z0-9_-]*\s+){0,2}${PLURAL_ENTITY_NOUNS}\b`,
  "i",
);

const PLURAL_QUANTIFIER_MIN2_RE = new RegExp(
  String.raw`\bboth\b|\b(?:a\s+couple(?:\s+of)?|a\s+pair\s+of|multiple|several|a\s+few)\s+(?:(?:the|your|my|our|those|these)\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}${PLURAL_ENTITY_NOUNS}\b|\ball\s+(?:of\s+)?(?:(?:the|your|my|our|those|these)\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}${PLURAL_ENTITY_NOUNS}\b|\b(?:every|each)\s+(?:single\s+)?(?:[a-z][a-z0-9_-]*\s+){0,1}${SINGULAR_ENTITY_NOUNS}\b`,
  "i",
);

export function extractClaimMinCardinality(
  clause: string,
  kind: CompletionClaimKind,
  expectedCounts?: readonly ClaimCountExpectation[],
): number | undefined {
  // Single test-runner command verifies `"all the tests"`; only require >= 2 test receipts when
  // explicitly claiming multiple test suites (`"both test suites"`, `"two test suites"`).
  if (kind === "test_run") {
    if (/\b(?:both|two|2)\s+(?:test\s+|spec\s+)?suites\b/i.test(clause)) return 2;
    return undefined;
  }
  if (kind === "build_run" || kind === "command") return undefined;

  let minCount = 0;
  if (expectedCounts) {
    for (const c of expectedCounts) {
      if (
        (c.metric === "filesWritten" ||
          c.metric === "filesCreated" ||
          c.metric === "filesDeleted" ||
          c.metric === "filesRead") &&
        c.value >= 2
      ) {
        minCount = Math.max(minCount, c.value);
      }
    }
  }
  const cardMatch = CARDINAL_ENTITY_RE.exec(clause);
  if (cardMatch?.[1]) {
    const n = parseCardinalNumberToken(cardMatch[1]);
    if (n !== null && n >= 2) {
      minCount = Math.max(minCount, n);
    }
  }
  if (PLURAL_QUANTIFIER_MIN2_RE.test(clause)) {
    minCount = Math.max(minCount, 2);
  }
  return minCount >= 2 ? minCount : undefined;
}
