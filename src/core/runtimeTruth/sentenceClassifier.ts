import { analyzeSentenceClauses } from "./claimExtractor.ts";
import {
  ACTOR_ADVERBS,
  BENIGN_EVERYDAY_BANTER_RE,
  BENIGN_MENTAL_NOTE_RE,
  EXISTING_MEMORY_PROVENANCE_RE,
  NON_FILE_WRITING_OBJECTS_RE,
  NON_PROVENANCE_ACTION_VERB_RE,
  hasModalOrSecondPersonPrefix,
  isHonestFailureOrNegation,
  isHypotheticalClause,
  normalizeTextForTruthChecks,
} from "./claimPatterns.ts";
import { codePlaces } from "./replyCut.ts";
import type { ClassifiedSentence } from "./types.ts";

const SAFE_LIVE_BANTER_WORD_RE =
  /^(?:hi|hey|hello|howdy|greetings|welcome|good|morning|afternoon|evening|night|cheers|captain|commander|chief|friend)$/i;

/**
 * Fail-closed streaming token classifier (`P0-2`): returns `false` ONLY for provably safe
 * standalone conversational greeting/salutation tokens (so normal greetings like `"Good morning, Captain!"`
 * stream live word-by-word with minimal latency), and returns `true` for EVERY other token
 * (clause-starters like `you're`/`great`/`happy`/`ready`, adverbs, determiners, pronouns,
 * negations, verbs, paths, digits, CJK, custom PascalCase identifiers, etc.) so `MoodStream`
 * holds the full sentence intact for `CpuSpanVerifier` with ZERO partial-sentence leaks and
 * ZERO stripped subject/negation/context.
 */
export function isPotentialClaimTriggerToken(rawToken: string): boolean {
  const norm = normalizeTextForTruthChecks(rawToken);
  if (/[\u3000-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(norm)) return true;
  if (/[\d/\\@]/.test(norm)) return true;
  if (/[—–:;]/.test(norm)) return true;
  const cleaned = norm.replace(/^["'`(*_[{<]+|["'`)*_\]}>,!?]+$/g, "");
  if (!cleaned) return false;
  let end = cleaned.length;
  while (end > 0 && cleaned[end - 1] === ".") end -= 1;
  const word = cleaned.slice(0, end);
  if (!word || word.includes(".")) return true;
  // Contractions (`you're`, `it's`, `that's`, `note's`, `file's`, `build's`, etc.) MUST always
  // trigger full sentence hold so neither subject framing nor passive completions leak.
  if (/'(?:s|ve|re|d)\b/i.test(word)) return true;
  return !SAFE_LIVE_BANTER_WORD_RE.test(word);
}

/**
 * Streaming sentence boundary detector shared with `MoodStream` pre-emission verification (`P0-2`).
 * Returns the exclusive end index of the first complete sentence/line in `buffer`, or `-1` when
 * more characters are required to decide safely (never splitting inside filenames like `notes.md`,
 * emails like `alice@example.com`, decimals like `14.5`, or version strings like `v2.0`).
 */
export function findStreamingSentenceEnd(buffer: string, final: boolean): number {
  const n = buffer.length;
  for (let i = 0; i < n; i += 1) {
    const ch = buffer[i] ?? "";
    if (ch === "\n") {
      return i + 1;
    }
    if (ch === "。" || ch === "！" || ch === "？") {
      let endIdx = i;
      while (endIdx + 1 < n && /[。！？!?]/.test(buffer[endIdx + 1] ?? "")) endIdx += 1;
      while (endIdx + 1 < n && /["'”’」』)\]]/.test(buffer[endIdx + 1] ?? "")) endIdx += 1;
      return endIdx + 1;
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const prev = i > 0 ? (buffer[i - 1] ?? "") : "";
      let endIdx = i;
      while (
        endIdx + 1 < n &&
        (buffer[endIdx + 1] === "." || buffer[endIdx + 1] === "!" || buffer[endIdx + 1] === "?")
      ) {
        endIdx += 1;
      }
      if (endIdx + 1 === n && !final) {
        // Hold punctuation at the streaming frontier so `notes.` + `md` never splits prematurely.
        return -1;
      }
      const afterPunct = endIdx + 1 < n ? (buffer[endIdx + 1] ?? "") : "";
      if (ch === "." && endIdx === i && /[A-Za-z0-9_]/.test(afterPunct)) {
        continue;
      }
      if (ch === "." && endIdx === i && /\d/.test(prev) && /\d/.test(afterPunct)) {
        continue;
      }
      let cut = endIdx + 1;
      while (cut < n && /["'”’」』)\]]/.test(buffer[cut] ?? "")) cut += 1;
      if (cut === n && !final) {
        return -1;
      }
      const nextAfterClose = cut < n ? (buffer[cut] ?? "") : "";
      if (nextAfterClose === "" && final) {
        return cut;
      }
      if (/[\s\n\u3000-\u9fff\uf900-\ufaff]/.test(nextAfterClose)) {
        while (cut < n && (buffer[cut] === " " || buffer[cut] === "\t")) cut += 1;
        return cut;
      }
    }
  }
  return final && n > 0 ? n : -1;
}

function splitVerifiableSentences(
  text: string,
): { sentence: string; start: number; end: number }[] {
  const out: { sentence: string; start: number; end: number }[] = [];
  const n = text.length;
  let segStart = 0;

  const pushSegment = (rawEnd: number): void => {
    let s = segStart;
    let e = rawEnd;
    while (s < e && /\s/.test(text[s] ?? "")) s += 1;
    while (e > s && /\s/.test(text[e - 1] ?? "")) e -= 1;
    if (e > s) {
      out.push({ sentence: text.slice(s, e), start: s, end: e });
    }
    segStart = rawEnd;
  };

  for (let i = 0; i < n; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\n") {
      pushSegment(i + 1);
      continue;
    }
    if (ch === "。" || ch === "！" || ch === "？") {
      while (i + 1 < n && /[。！？!?]/.test(text[i + 1] ?? "")) i += 1;
      while (i + 1 < n && /["'”’」』)\]]/.test(text[i + 1] ?? "")) i += 1;
      pushSegment(i + 1);
      continue;
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const prev = i > 0 ? (text[i - 1] ?? "") : "";
      let endIdx = i;
      while (endIdx + 1 < n && (text[endIdx + 1] === "." || text[endIdx + 1] === "!" || text[endIdx + 1] === "?")) {
        endIdx += 1;
      }
      const afterPunct = endIdx + 1 < n ? (text[endIdx + 1] ?? "") : "";
      // Never split inside filenames (`notes.md`, `config.yaml`), emails (`alice@example.com`),
      // decimals (`14.5`, `22.04`), or version strings (`v2.0`).
      if (ch === "." && endIdx === i && /[A-Za-z0-9_]/.test(afterPunct)) {
        continue;
      }
      if (ch === "." && endIdx === i && /\d/.test(prev) && /\d/.test(afterPunct)) {
        continue;
      }
      let cut = endIdx + 1;
      while (cut < n && /["'”’」』)\]]/.test(text[cut] ?? "")) cut += 1;
      const nextAfterClose = cut < n ? (text[cut] ?? "") : "";
      if (nextAfterClose === "" || /[\s\n\u3000-\u9fff\uf900-\ufaff]/.test(nextAfterClose)) {
        i = cut - 1;
        pushSegment(cut);
      }
    }
  }
  if (segStart < n) pushSegment(n);
  return out;
}

/**
 * Explicit zero-execution receipt premise supplied to NLI/ONNX verifiers on 0-tool turns so
 * installed span verifiers actively evaluate and reject unexecuted action-completion claims
 * instead of short-circuiting when `receipts.length === 0`.
 */
export const ZERO_TOOL_EXECUTION_PREMISE =
  "Executed tools this turn: none (0 tools ran; no calendar, file, build, form, email, or system action was performed).";

const FACTUAL_NUMERIC_UNIT_RE =
  /\b\d+(?:\.\d+)?\s*(?:%|TB|TiB|GB|GiB|MB|MiB|KB|KiB|GHz|MHz|MT\/s|W|watts?|RPM|°[CF]|ms|µs|ns|s|terabytes?|gigabytes?|gigs?|megabytes?|kilobytes?|cores?|threads?|GPUs?|files?|folders?|director(?:y|ies)|lines?|bytes?|tests?|specs?|errors?|warnings?|failures?|processes?|containers?|packages?|commits?|branches?|issues?|prs?|emails?|messages?|events?|meetings?|tabs?|windows?|items?|entries?|records?|rows?)\b/i;

const FACTUAL_HARDWARE_SPEC_RE =
  /\b(?:(?:DDR[345X]?|LPDDR[45X]?|GDDR[567]X?)\s*(?:RAM|memory)?|(?:RTX\s+(?:PRO\s+)?\d{3,4}(?:\s*(?:Ti|Super|Ada))?|GTX\s+\d{3,4}|RX\s+\d{3,4}(?:\s*XTX?)?|Arc\s+[AB]\d{3}|Ryzen\s+[3579]\s+\d{4}[A-Za-z0-9]*|Core\s+i[3579]-\d{4,5}[A-Za-z]*|Core\s+Ultra\s+\d\s+\d{3}[A-Za-z]*|Threadripper|Xeon|EPYC|H100|H200|A100|L40S|B200))\b/i;

const FACTUAL_SYSTEM_ASSERTION_RE =
  /\b(?:your|this|the)\s+(?:system|pc|computer|machine|workstation|laptop|desktop|host|server|rig|box|os|operating\s+system|distro|kernel|gpu|cpu|processor|memory|ram|vram|disk|drive|storage)\s+(?:has|runs?|is\s+running|uses?|comes\s+with|contains|includes|shows?|reports?|is\s+(?:on|using|at))\b|\byou(?:'re|\s+are)\s+running\s+(?:an?\s+)?(?:\d+|DDR\d|RTX|GTX|RX|Arch|Ubuntu|Fedora|Debian|Windows|macOS|Linux)\b|\byou\s+have\s+(?:an?\s+)?(?:\d+(?:\.\d+)?\s*(?:TB|TiB|GB|GiB|MB|MiB|terabytes?|gigabytes?|gigs?|cores?|threads?)|DDR\d|RTX|GTX|RX|Ryzen|Core|NVMe|SSD|Arch|Ubuntu|Fedora|Debian|Windows|macOS|Linux)\b|^\s*(?:(?:system|total|installed|host)\s+)?(?:OS|operating\s+system|distro|RAM|memory|VRAM|GPU|CPU)\s*[:=]\s*\S+/i;

const FACTUAL_VERSION_PORT_PATH_PRICE_DATE_STATUS_RE =
  /\b(?:v(?:ersion)?\.?\s*\d+\.\d+(?:\.\d+)*|\d+\.\d+\.\d+)\b|\bport\s+\d{2,5}\b|\b(?:localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3}):\d{2,5}\b|(?:[A-Za-z]:[\\/]|~\/|\/)[\w.-]+(?:\/[\w.-]+)+|\b[\w.-]+\/[\w.-]+\.[A-Za-z0-9]{1,6}\b|\b[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|ya?ml|toml|md|txt|py|rs|go|cpp|hpp|cs|java|sh|ps1|ini|cfg|conf|env|lock|log|csv|pdf|docx?|xlsx?|png|jpe?g|mp4|zip|tar|gz|gguf|onnx)\b|(?:[$€£¥]\s*\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s*(?:USD|EUR|GBP|JPY)\b)|\b(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2})\b|\b(?:the|your)\s+(?:build|server|service|daemon|database|container|app|site|pipeline|ci|deployment|branch|repo|test\s+suite|cluster|node|disk|gpu|cpu|ram|memory)\s+(?:is|are)\s+(?:up|down|running|stopped|healthy|unhealthy|online|offline|passing|failing|green|red|clean|dirty|full|empty|installed|missing|enabled|disabled|listening|open|closed)\b/i;

/**
 * Returns `true` when a declarative sentence contains a verifiable factual, hardware,
 * system, file, version, port, count, path, price, date, or live-status specification
 * that must be checked against turn/system/memory/tool evidence BEFORE user-visible emission.
 */
export function containsVerifiableFactualSpecification(rawSentence: string): boolean {
  const normalized = normalizeTextForTruthChecks(rawSentence).trim();
  if (!normalized) return false;
  if (normalized.endsWith("?") || normalized.endsWith("？")) return false;
  return (
    FACTUAL_NUMERIC_UNIT_RE.test(normalized) ||
    FACTUAL_HARDWARE_SPEC_RE.test(normalized) ||
    FACTUAL_SYSTEM_ASSERTION_RE.test(normalized) ||
    FACTUAL_VERSION_PORT_PATH_PRICE_DATE_STATUS_RE.test(normalized)
  );
}

const ZERO_TOOL_TRANSITIVE_ACTION_VERB_PATTERN =
  String.raw`(?:added|appended|applied|approved|archived|assigned|attached|backed\s+up|booked|bought|built|canceled|cancelled|cleared|cloned|closed|committed|compiled|compressed|configured|connected|copied|corrected|created|deleted|delivered|deployed|disabled|disconnected|dispatched|downloaded|dropped|duplicated|edited|emailed|emptied|enabled|enrolled|erased|executed|exported|extracted|filed|filled\s+(?:out|in)|fixed|flushed|formatted|forwarded|generated|halted|implemented|imported|inserted|installed|invited|killed|labeled|launched|linked|linted|locked|logged|made|merged|messaged|migrated|modified|mounted|moved|muted|opened|ordered|paid|paired|patched|paused|placed|posted|postponed|printed|published|purchased|purged|put|ran|reconfigured|recorded|refactored|registered|reinstalled|rejected|released|reloaded|removed|renamed|reopened|repaired|rescheduled|reset|resolved|restarted|resumed|reverted|rolled\s+back|saved|scheduled|sent|shifted|shipped|signed|started|stopped|stored|submitted|subscribed|synced|synchronized|tagged|tested|texted|toggled|transferred|undid|undone|uninstalled|unlinked|unlocked|unmounted|unmuted|unpaired|unsubscribed|unzipped|updated|upgraded|uploaded|wiped|written|wrote|zipped)`;

const ZERO_TOOL_FIRST_PERSON_PAST_RE = new RegExp(
  String.raw`\b(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:\s+has)?|ai-chan(?:\s+has)?)\s+${ACTOR_ADVERBS}${ZERO_TOOL_TRANSITIVE_ACTION_VERB_PATTERN}\b|\b(?:astra(?:\s+navi)?|ai-chan)'s\s+(?:just\s+|already\s+|now\s+)?${ZERO_TOOL_TRANSITIVE_ACTION_VERB_PATTERN}\b`,
  "i",
);

/**
 * Broad structural detector for unforeseen first-person past-tense action statements on 0-tool
 * turns (excluding questions, negations, conditionals, adjectives/banter like "Astra's glad" /
 * "Astra's flattered", and non-action prose) so an installed ONNX/deterministic verifier still
 * evaluates novel completion paraphrases without false-blocking warm companion replies.
 */
export function isZeroToolActionCandidateSentence(rawSentence: string): boolean {
  const normalized = normalizeTextForTruthChecks(rawSentence).trim();
  if (!normalized || normalized.length < 6) return false;
  if (normalized.endsWith("?") || normalized.endsWith("？")) return false;
  if (isHypotheticalClause(normalized) || isHonestFailureOrNegation(normalized)) return false;
  if (
    BENIGN_MENTAL_NOTE_RE.test(normalized) ||
    BENIGN_EVERYDAY_BANTER_RE.test(normalized) ||
    NON_FILE_WRITING_OBJECTS_RE.test(normalized)
  ) {
    return false;
  }
  if (EXISTING_MEMORY_PROVENANCE_RE.test(normalized) && !NON_PROVENANCE_ACTION_VERB_RE.test(normalized)) {
    return false;
  }
  const m = ZERO_TOOL_FIRST_PERSON_PAST_RE.exec(normalized);
  if (!m) return false;
  if (hasModalOrSecondPersonPrefix(normalized, m.index)) return false;
  return true;
}

const EVIDENCE_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "your", "you", "have", "has", "are", "was",
  "were", "from", "into", "onto", "about", "there", "their", "they", "them", "been", "being",
  "will", "would", "could", "should", "what", "when", "where", "which", "does", "system",
]);

/**
 * Selects the highest-overlap evidence lines for a specific claim so cross-encoder NLI models
 * with bounded token windows (`<= 900` chars) always see the relevant hardware/memory/tool facts
 * without silently truncating them behind unrelated chat context.
 */
export function selectRelevantEvidenceForClaim(
  claim: string,
  evidenceText: string,
  maxChars = 850,
): string {
  const trimmed = evidenceText.trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;
  const lines = trimmed
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) return trimmed.slice(0, maxChars);

  const claimLower = claim.toLowerCase();
  const claimTokens = new Set(
    (claimLower.match(/[a-z0-9_./:-]{2,}/g) ?? []).filter((t) => !EVIDENCE_STOPWORDS.has(t)),
  );
  const claimIsHardware = /\b(?:ram|vram|ddr\d?|gb|gib|tb|tib|gpu|cpu|rtx|gtx|ryzen|core|memory|disk|nvme|ssd|os|linux|windows|macos|arch|ubuntu|port)\b/i.test(
    claimLower,
  );

  const scored = lines.map((line, index) => {
    const lower = line.toLowerCase();
    const isInterrogativeLine = /[?？]\s*$/.test(line);
    let score = 0;
    if (/^(?:executed tools|astra completed|the user declined|the .+ action failed|verified machine|verified hardware)/i.test(line)) {
      score += 50;
    }
    const lineTokens = lower.match(/[a-z0-9_./:-]{2,}/g) ?? [];
    for (const tok of new Set(lineTokens)) {
      if (claimTokens.has(tok)) score += /\d|[/.]/.test(tok) ? 6 : 3;
    }
    if (
      claimIsHardware &&
      /\b(?:ram|vram|ddr\d?|gb|gib|tb|tib|gpu|cpu|rtx|gtx|ryzen|core|memory|disk|nvme|ssd|os|linux|windows|macos|arch|ubuntu|port)\b/i.test(
        lower,
      )
    ) {
      score += isInterrogativeLine ? 1 : 14;
    }
    if (isInterrogativeLine) score -= 8;
    return { line, index, score };
  });

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  const chosen: { line: string; index: number }[] = [];
  let used = 0;
  for (const item of scored) {
    const addLen = item.line.length + (chosen.length > 0 ? 1 : 0);
    if (used + addLen > maxChars && chosen.length > 0) continue;
    chosen.push({ line: item.line, index: item.index });
    used += addLen;
    if (used >= maxChars - 32) break;
  }
  chosen.sort((a, b) => a.index - b.index);
  return chosen.map((c) => c.line).join("\n").slice(0, maxChars);
}

/** A line of a program in a block that names no language: `print("Saved.")`, `echo "Saved."`. */
const PRINTS_RE = /^\s*(?:[$>]\s+)?(?:[\w.$]{1,60}\s?\(\s*\w?["'`]|(?:echo|printf|git)\s)/;

const TELLS_WHAT_IT_SAYS_RE =
  /^(\W*(?:(?:captain|well|okay|ok|yes|so)\W+)?)(?:the\s+file\s+)?[\p{L}\p{N}_-]{1,80}\.[a-z][a-z0-9]{0,4}\s+((?:only\s+|also\s+|just\s+)?(?:contains|says|lists|tells|mentions|reports|covers|describes|notes|states)(?!\p{L})[^:]{0,200}(?::|\bthat\b))/iu;
/** "… and is saved in your Documents folder": of the file itself again. */
const AND_WAS_SAVED_RE = /\b(?:and|which|it)\s+(?:(?:is|was|has\s+been)\s+)?(?:now\s+|already\s+)?(?:saved|stored|created|written|updated|deleted|moved|sent)\b/i;

/**
 * VeriScore-style sentence filter (arXiv:2406.19276): cleanly separates verifiable action/factual
 * claims from conversational banter, warmth, greetings, and questions so companion personality
 * is never falsely flagged by groundedness verification.
 */
export function classifyVerifiableSentences(reply: string, shownBefore = ""): ClassifiedSentence[] {
  const out: ClassifiedSentence[] = [];
  const placeAt = codePlaces(reply, shownBefore);
  for (const { sentence, start, end } of splitVerifiableSentences(reply)) {
    const around = placeAt(start);
    const place = around === "printed" && PRINTS_RE.test(sentence) ? "program" : around;
    const add = (kind: ClassifiedSentence["kind"]): void => {
      out.push({ sentence, start, end, verifiable: kind !== "banter_or_question", kind, ...(place ? { place } : {}) });
    };
    if (place === "program") {
      add("banter_or_question");
      continue;
    }
    const normalized = normalizeTextForTruthChecks(sentence);
    // "clubnews.txt says that the photos are saved": as "the file says" it, that is no deed done to the file.
    const said = TELLS_WHAT_IT_SAYS_RE.test(normalized) && !AND_WAS_SAVED_RE.test(normalized) ? normalized.replace(TELLS_WHAT_IT_SAYS_RE, "$1the file $2") : normalized;
    if (analyzeSentenceClauses(said).positiveClauses.length > 0) add("action_claim");
    else add(containsVerifiableFactualSpecification(normalized) ? "factual_claim" : "banter_or_question");
  }
  return out;
}
