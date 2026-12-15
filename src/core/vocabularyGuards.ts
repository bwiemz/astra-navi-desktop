import { classifyControlCommand } from "./controlSeparation.ts";
import { isTimerEditShape } from "./fastFollowUps.ts";
import { parseFastVoiceCommand } from "./fastVoiceCommands.ts";
import { MAX_VOCABULARY_ENTRIES, type VocabularyEntry } from "./vocabulary.ts";
import { readBackAsk } from "./voice/readBack.ts";
import { afterWakeName } from "./wakeName.ts";
import { isSpeechPhrase, nameForms } from "../shared/interruptionPhrases.ts";

/** What he typed on the page, before it is saved. */
export interface VocabularyCandidate {
  term: string;
  heardAs: string[];
  sayAs?: string;
}

export const VOCABULARY_STOP_WORDS_REASON =
  "That's one of her stop words; it always keeps its meaning.";
export const VOCABULARY_COMMAND_REASON =
  "That's one of her voice commands; it always keeps its meaning.";
const STOP_WORDS_REASON = VOCABULARY_STOP_WORDS_REASON;
const COMMAND_REASON = VOCABULARY_COMMAND_REASON;
const STOP_KINDS: ReadonlySet<string> = new Set(["stop", "mute", "hands_off"]);
const ADDRESS = /:\/\/|https?:\/\//i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether `text` holds `name` as a whole word (letters and digits bound it), any case. */
function holdsWholeWord(text: string, name: string): boolean {
  const n = name.trim();
  if (n === "") return false;
  const body = n.split(/\s+/).map(escapeRe).join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** The reason a word or phrase on its own may not be taught, or null. */
function commandReason(form: string, herName: string): string | null {
  const fast = parseFastVoiceCommand(form);
  if (
    (fast !== null && STOP_KINDS.has(fast.kind)) ||
    classifyControlCommand(form) !== null ||
    isSpeechPhrase(form, herName || undefined)
  ) {
    return STOP_WORDS_REASON;
  }
  return fast !== null || readBackAsk(form) !== null || isTimerEditShape(form)
    ? COMMAND_REASON
    : null;
}

/**
 * Why this entry may not be saved, in words for the settings page, or null when it may.
 * Every form is trimmed first and checked on its own: a longer phrase that only contains a
 * stop word is allowed, because the gates run on the words as heard.
 */
export function vocabularyRefusal(
  candidate: VocabularyCandidate,
  existing: readonly VocabularyEntry[],
  names: {
    herName: string;
    otherNames: readonly string[];
    /** The name her wake gate is given (the character's display name); `herName` when absent. */
    wakeName?: string;
  },
): string | null {
  if (existing.length >= MAX_VOCABULARY_ENTRIES) {
    return `She can know ${MAX_VOCABULARY_ENTRIES} words. Forget one first.`;
  }
  const trimmed = {
    term: candidate.term.trim(),
    heardAs: candidate.heardAs.map((f) => f.trim()),
    // A say-as that is only blanks is no say-as.
    ...(candidate.sayAs !== undefined && candidate.sayAs.trim() !== ""
      ? { sayAs: candidate.sayAs.trim() }
      : {}),
  };
  if (trimmed.term === "") return "Write the word as it should be spelled.";
  if (trimmed.heardAs.length === 0 || trimmed.heardAs.some((f) => f === "")) {
    return "Write at least one way it sounds, and no empty ones.";
  }
  const everyField = [trimmed.term, ...trimmed.heardAs, trimmed.sayAs ?? ""];
  if (everyField.some((f) => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(f))) {
    return "Line breaks and hidden characters can't be used.";
  }
  if (trimmed.term.length > 40) return "Keep the word to 40 letters or fewer.";
  if (trimmed.heardAs.length > 5 || trimmed.heardAs.some((f) => f.length > 40)) {
    return "Give up to 5 ways it's heard, each 40 letters or fewer.";
  }
  if ((trimmed.sayAs ?? "").length > 60) return "Keep how it's said to 60 letters or fewer.";

  if (ADDRESS.test(trimmed.term) || ADDRESS.test(trimmed.sayAs ?? "")) {
    return "Web addresses can't be taught; use a plain word.";
  }

  // The matcher treats a run of blanks as one, so "en  es el" and "en es el" are one form.
  const lower = (s: string): string => s.toLowerCase().replace(/\s+/g, " ");
  const term = lower(trimmed.term);
  const forms = trimmed.heardAs.map(lower);
  if (new Set(forms).size !== forms.length) return "Each way it sounds should be different.";
  if (forms.includes(term)) return "A way it sounds can't be the same as the word itself.";

  for (const other of existing) {
    const otherForms = other.heardAs.map(lower);
    const taken = forms.find((f) => otherForms.includes(f));
    if (taken !== undefined) {
      return "That sound already belongs to another word.";
    }
    if (otherForms.includes(term)) {
      return `"${trimmed.term}" is already a way "${other.term}" sounds. Words can't lead to each other.`;
    }
    if (forms.includes(lower(other.term))) {
      return `"${other.term}" is already a word she knows. Words can't lead to each other.`;
    }
  }

  // Her name as the voice gates hear it, whole or by its first word, and her other names as set.
  const namesHeard = [...nameForms(names.herName), ...names.otherNames];
  // The say-as too: while Listen plays, his words that are a whole form of the word, say-as
  // included, are taken for hers, so a command or her name as the say-as would drop his own.
  const taught = [trimmed.term, ...trimmed.heardAs];
  if (trimmed.sayAs !== undefined) taught.push(trimmed.sayAs);
  for (const form of taught) {
    const reason = commandReason(form, names.herName);
    if (reason !== null) return reason;
    if (
      namesHeard.some((name) => holdsWholeWord(form, name)) ||
      // Her wake gate answers to her built-in names whatever she is called ("astro navi",
      // アストラ, 星航), and to her name whole.
      afterWakeName(form, names.otherNames, names.wakeName ?? names.herName) !== null
    ) {
      return "That holds her name. Leave her name out.";
    }
  }
  return null;
}
