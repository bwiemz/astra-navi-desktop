import type { Gesture } from "../../shared/gestures.ts";
import type { ExpressiveCueFrame } from "../../shared/visemes.ts";
import type { CompanionStateData } from "../companionState.ts";
import { LANGUAGES, type LanguageCode } from "../languages.ts";
import type { UserVocalTone } from "./expressiveAudio.ts";
import { sayable, takeHints, withLinkTitles, type SpeechHint } from "./settledReply.ts";

/**
 * Turns what the assistant wrote into what she should say: no markup, no code, nothing
 * that sounds wrong read aloud. Also cuts streamed text into sentences, so speech can
 * start before the reply is finished.
 */

const PROSODY_MARKER_RE = /\[(pause\s+\d+(?:ms|s)|sigh|whisper|emphasis|quiet)\]/gi;
const MOOD_TAG_RE = /\[\[[a-z]{3,12}\]\]/gi;

const PROVENANCE_BADGE_ECHO_SOURCE =
  String.raw`\[(?:OWNER:told|HOUSEHOLD:[A-Za-z0-9_-]{1,32}|TOOL:verified\s+sha256:[0-9a-f]{8}\s+@[^\]\r\n]{4,32}|QUOTED:third_party|EXTERNAL:untrusted\s+[^\]\r\n]{1,80}|ASTRA:inferred)\]`;
const ECHOED_APP_MARKER_RE = new RegExp(
  String.raw`\[(?:ship's clock|on screen|your notes|event|voice|from another device)\]|${PROVENANCE_BADGE_ECHO_SOURCE}`,
  "i",
);
const ECHOED_APP_MARKER_GLOBAL_RE = new RegExp(
  String.raw`\[(?:ship's clock|on screen|your notes|event|voice|from another device)\]|${PROVENANCE_BADGE_ECHO_SOURCE}`,
  "gi",
);
/** Hallucinated trailing next-turn continuation starting with a speaker label + internal app marker. One line break and `\s*` hold all further ones. */
const ECHOED_NEXT_TURN_BLOCK_RE =
  /\r?\n\s*(?:(?:captain|user|owner)\s*:?\s*)?\[(?:ship's clock|on screen|your notes|event|voice|from another device)\][\s\S]*$/i;

/** True when a model reply accidentally echoes one of the app's own internal line markers. */
export function hasEchoedAppMarker(text: string): boolean {
  return ECHOED_APP_MARKER_RE.test(text);
}

/**
 * Strips echoed internal app markers (`[ship's clock]`, `[voice]`, `[your notes]`, `[on screen]`,
 * `[event]`, `[from another device]`) and truncates hallucinated trailing next-turn continuations
 * (e.g. `\n\nCaptain: [ship's clock] ...`) before text reaches UI, TTS, or conversation history.
 */
export function stripEchoedAppMarkers(text: string): string {
  if (!ECHOED_APP_MARKER_RE.test(text)) return text;
  let cleaned = text.replace(ECHOED_NEXT_TURN_BLOCK_RE, "");
  cleaned = cleaned
    .replace(ECHOED_APP_MARKER_GLOBAL_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .trim();
  return cleaned;
}

const OTHER_LETTERS_RE = /(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Common}\p{Script=Inherited}])\p{L}/gu;
const OTHER_SCRIPT_RUN_RE = /(?:(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Common}\p{Script=Inherited}])\p{L}|[\u3000-\u303f\u30fb\u30fc\uff00-\uffef])+/gu;

/**
 * What a voice that knows only Latin letters can say of a sentence: a word in other letters is left
 * out, and a sentence that is mostly in them is not said at all. It is there to be read.
 */
export function latinToSay(sentence: string): string {
  const others = sentence.match(OTHER_LETTERS_RE)?.length ?? 0;
  if (others === 0) return sentence;
  const latin = sentence.match(/[\p{Script=Latin}\p{Script=Greek}]/gu)?.length ?? 0;
  // One such letter says about as much as two Latin ones.
  if (others * 2 >= latin) return "";
  return sentence
    .replace(OTHER_SCRIPT_RUN_RE, " ")
    .replace(/[(["'“‘«][ \t]*[)\]"'”’»]/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ (?=[.,;:!?])/g, "")
    .trim();
}

const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HAN_KANA_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;

export function hasKana(text: string): boolean {
  return KANA_RE.test(text);
}

/**
 * The language a voice is told for a sentence. Told "English" for a Japanese one, the designed voice
 * made sounds that nobody understands. Kanji alone are Japanese beside a sentence with kana.
 */
export function languageToSay(sentence: string, set: LanguageCode, besideKana: boolean): LanguageCode {
  const eastern = sentence.match(HAN_KANA_RE)?.length ?? 0;
  const latin = sentence.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (eastern === 0 || eastern * 2 < latin) return set;
  return besideKana || hasKana(sentence) || set === "ja" ? "ja" : "zh";
}

/**
 * Strips prosody stage markers (`[pause 300ms]`, `[sigh]`, `[whisper]`, `[emphasis]`, `[quiet]`)
 * from visible chat text while preserving normal markdown, links, and line breaks.
 */
export function stripProsodyMarkers(text: string): string {
  return text
    .replace(PROSODY_MARKER_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .trim();
}

/**
 * The sentence she says when exact text was shown and not spoken, in her language, by her name
 * when she speaks of herself in the third person. It never mentions the screen.
 */
export function writtenOutLineFor(
  language: LanguageCode,
  displayName: string,
  speakInThirdPerson: boolean,
): string {
  const shortName = displayName.trim() || "Astra";
  const isAstra = shortName === "Astra" || shortName === "Astra Navi";
  if (language === "ja") {
    return speakInThirdPerson
      ? `${isAstra ? "アストラ" : shortName}が書いておいたよ。`
      : "書いておいたよ。";
  }
  if (language === "zh") {
    return speakInThirdPerson
      ? `${isAstra ? "阿斯特拉" : shortName}已经写出来了。`
      : "我已经写出来了。";
  }
  return speakInThirdPerson
    ? `${isAstra ? "Astra" : shortName} has written it out for you.`
    : "I've written it out for you.";
}

const FENCE_RE = /```(?:[\w+#.-]*\n)?([\s\S]*?)(?:```|$)/g;

const SPOKEN_INLINE_BACKTICK_RE = /`([^`\n]+)`/g;
const SPOKEN_INLINE_MARKUP_RE =
  /`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|(?<![*\w])\*[^*\s][^*\n]*?\*(?![*\w])|^#{1,6}\s+|^\s*(?:[-*•]|\d+[.)])\s+/m;
const SPOKEN_COMMAND_SPAN_RE = /[\s/\\~|=;<>]|--|^-/;

/**
 * True when the prose outside fenced code blocks in a spoken reply still contains inline code
 * backticks, markdown emphasis, headings, or bullet/numbered lists that sound broken read aloud.
 */
export function hasSpokenInlineMarkup(text: string): boolean {
  const { outside } = splitCodeBlocks(text);
  return SPOKEN_INLINE_MARKUP_RE.test(outside);
}

/** Counts speakable sentences outside fenced code blocks using `SentenceSplitter`. */
export function countSpokenProseSentences(text: string): number {
  const { outside } = splitCodeBlocks(text);
  const splitter = new SentenceSplitter();
  return [...splitter.push(outside), ...splitter.flush()].length;
}

/**
 * Sanitizes a spoken-mode reply when the model accidentally emits inline backticked commands,
 * markdown emphasis, lists, or rambling multi-sentence walls of prose outside fenced code blocks:
 * - Multi-token commands / flags / paths in inline backticks are lifted cleanly into a trailing
 *   fenced code block (shown on screen, not read aloud) and replaced in spoken prose with
 *   speakable phrasing ("the command below" / "that option").
 * - Plain single identifiers in backticks (e.g. `` `maxSlots` ``) keep their word with backticks
 *   removed.
 * - Inline markdown bold/italic, headings, and list prefixes outside fences are stripped into
 *   plain speakable text while preserving any existing fenced code blocks verbatim.
 * - When `maxProseSentences` is provided, trims excess trailing prose sentences beyond the
 *   spoken voice cap while keeping all fenced code blocks intact.
 */
export function sanitizeSpokenReply(
  text: string,
  options: { maxProseSentences?: number } = {},
): string {
  const maxProse = options.maxProseSentences;
  const needsTrim =
    typeof maxProse === "number" && countSpokenProseSentences(text) > Math.max(0, maxProse);
  if (!hasSpokenInlineMarkup(text) && !needsTrim) return text;

  const existingBlocks = new Set<string>();
  const segments: { kind: "prose" | "fence"; raw: string }[] = [];
  let cursor = 0;
  FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      segments.push({ kind: "prose", raw: text.slice(cursor, match.index) });
    }
    const body = (match[1] ?? "").trim();
    if (body) existingBlocks.add(body);
    segments.push({ kind: "fence", raw: match[0] });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    segments.push({ kind: "prose", raw: text.slice(cursor) });
  }

  const extracted: string[] = [];
  let liftedCount = 0;
  let remainingProseBudget = typeof maxProse === "number" ? Math.max(0, maxProse) : Infinity;
  const cleanedSegments = segments.map((seg) => {
    if (seg.kind === "fence") return seg.raw;
    let prose = seg.raw.replace(SPOKEN_INLINE_BACKTICK_RE, (_all, rawInner: string) => {
      const inner = rawInner.trim();
      if (!inner) return "";
      if (SPOKEN_COMMAND_SPAN_RE.test(inner)) {
        if (!existingBlocks.has(inner) && !extracted.includes(inner)) {
          extracted.push(inner);
        }
        liftedCount += 1;
        return liftedCount === 1 ? "the command below" : "that option";
      }
      return inner;
    });
    prose = prose
      .replace(/\*\*([^*\n]+)\*\*/g, "$1")
      .replace(/__([^_\n]+)__/g, "$1")
      .replace(/(?<![*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+([.,!?;:])/g, "$1");
    if (Number.isFinite(remainingProseBudget)) {
      if (remainingProseBudget <= 0) {
        return "";
      }
      const splitter = new SentenceSplitter();
      const sents = [...splitter.push(prose), ...splitter.flush()];
      if (sents.length > remainingProseBudget) {
        const kept = sents.slice(0, remainingProseBudget);
        remainingProseBudget = 0;
        const joiner = kept.every((s) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s))
          ? ""
          : " ";
        return kept.join(joiner);
      }
      remainingProseBudget -= sents.length;
    }
    return prose;
  });

  let result = cleanedSegments
    .filter((s) => s.trim().length > 0)
    .join("\n\n")
    .trim();
  if (extracted.length > 0) {
    result = result
      ? `${result}\n\n\`\`\`\n${extracted.join("\n")}\n\`\`\``
      : `\`\`\`\n${extracted.join("\n")}\n\`\`\``;
  }
  return result;
}

/**
 * Her text split as speech splits it: a fence runs to its closing fence, or to the end.
 * The language tag is dropped. `outside` is everything that is not in a fence.
 */
export function splitCodeBlocks(text: string): { outside: string; blocks: string[] } {
  const blocks: string[] = [];
  const outside = text.replace(FENCE_RE, (_all, body: string) => {
    blocks.push(body.replace(/\n$/, ""));
    return " ";
  });
  return { outside, blocks };
}

/** The spoken location of a file and line: its name, then "line N". */
export function spokenLocation(file: string, line?: number): string {
  const name = file.split(/[\\/]/).filter(Boolean).pop() ?? file;
  return line === undefined ? name : `${name}, line ${line}`;
}

// A path is anchored (a drive letter, a leading slash, "./", "../" or "~/") or ends in a file name
// with an extension that starts with a letter (so 1.5/2.5 is not a
// path). Slash-joined plain words (and/or, TCP/IP), numbers and URLs are not paths.
// It may be followed by "(N)", ":N", ":N:M" or ", line N".
const EXACT_PATH_RE =
  /(?<![\w:/\\.~-])((?:(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])[\w.-]+(?:[\\/][\w.-]+)*|(?:[\w.-]+[\\/])+[\w.-]*\.[A-Za-z]\w*))(?:\((\d+)\)|:(\d+)(?::(\d+))?|,\s*line\s+(\d+))?/g;

// A URL with any scheme, to its first space. Punctuation at its end belongs to the sentence.
// The scheme starts where its run of scheme characters starts, so a long run with no "://" is
// tried once, not from each of its characters (which took seconds on a 50 000-character token).
// The punctuation at its end is split off in code (`splitUrlEnd`): a pattern that tried each end
// of the URL against it took seconds on a URL holding a long run of dots.
const URL_RE = /(?<![\w+.-])([\w+.-]*):\/\/(\S*)/g;
const URL_END_PUNCTUATION = new Set([...".,;:!?'\")]"]);

/** A URL's text after "://", split into the URL and the sentence's punctuation at its end. */
function splitUrlEnd(tail: string): { rest: string; after: string } {
  let end = tail.length;
  while (end > 0 && URL_END_PUNCTUATION.has(tail[end - 1] ?? "")) end -= 1;
  return { rest: tail.slice(0, end), after: tail.slice(end) };
}
const URL_WORDS: Record<string, string> = {
  "/": "slash",
  ".": "dot",
  ":": "colon",
  "?": "question mark",
  "=": "equals",
};
// What speech would drop or rewrite, said as a word. A full stop next to one is left against it,
// so "*.log" stays one word and no sentence ends there.
const SYMBOL_WORDS: Record<string, string> = {
  "|": "pipe",
  ">": "greater than",
  "<": "less than",
  "*": "star",
  "#": "hash",
  "&": "ampersand",
  "\\": "backslash",
  "/": "slash",
  "`": "backtick",
};

/**
 * Every word and number in order, for "read me the exact …". What it returns is final: speech
 * cleans nothing more out of it (`cleanForSpeech` leaves it as it is), so every word is said.
 */
export function readExactly(text: string): string {
  const words = text
    .replace(URL_RE, (_all, scheme: string, tail: string) => {
      const { rest, after } = splitUrlEnd(tail);
      return ` ${scheme} colon slash slash ${rest.replace(/[/.:?=]/g, (c) => ` ${URL_WORDS[c] ?? c} `)}${after} `;
    })
    .replace(
      EXACT_PATH_RE,
      (_all, file: string, paren?: string, line?: string, column?: string, lineWord?: string) => {
        const where = spokenLocation(file, Number(paren ?? line ?? lineWord) || undefined);
        return column === undefined ? where : `${where}, column ${column}`;
      },
    )
    .replace(/::|->|_/g, " ")
    .replace(/~/g, " tilde ")
    .replace(/[|<>*#&\\/`]/g, (symbol, at: number, all: string) => {
      const before = all[at - 1] === "." ? "" : " ";
      const after = all[at + 1] === "." ? "" : " ";
      return `${before}${SYMBOL_WORDS[symbol] ?? symbol}${after}`;
    })
    .replace(/(^|\s)--(?=\w)/g, "$1dash dash ")
    .replace(/(^|\s)-(?=\w)/g, "$1dash ")
    .replace(/\p{Extended_Pictographic}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    // Speech takes these for its own mood and prosody tags and drops them: break them open.
    .replace(MOOD_TAG_RE, (tag) => `[ ${tag.slice(1, -1)} ]`)
    .replace(PROSODY_MARKER_RE, (_tag, inner: string) => `[ ${inner} ]`);
  return (
    withoutBlocks(words)
      // A list mark opening a piece of speech is dropped by it: say the mark, or keep its number.
      // Speech cuts a piece at a sentence's end, and also after a colon, comma, semicolon or dash
      // and after full-width punctuation, which needs no space after it.
      .replace(
        /(^|[.!?…,;:] |[—–。！？、，；：」』”] ?)(?:(\d+)[.)]|([-•])) /g,
        (_all, start: string, number?: string, mark?: string) =>
          `${start}${number ?? (mark === "-" ? "dash" : "bullet")} `,
      )
  );
}

/**
 * Exact text can look like a tag, a tool call or the name of a server's tool, which are taken out
 * of what she says. No voice says a bracket, so without them all its words are kept.
 */
function withoutBlocks(text: string): string {
  if (sayable(text) === text) return text;
  return text
    .replace(/[[\]{}]/g, " ")
    .replace(/\bmcp:(?=\S)/gi, "$& ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A slash-joined run as it is said aloud: a path becomes its last part. The whole run is
 * matched from its start, so a relative path's first folder is not left in front of the name.
 * A rooted path counts as a path, and so does an unrooted run of four parts or more, or of three
 * ending in a file name; "and/or", "TCP/IP/UDP" and all-number runs (a date, a fraction) are left
 * as written.
 */
function spokenPath(run: string): string {
  const parts = run.split("/");
  const fileName = /\.\w+$/.test(parts.at(-1) ?? "");
  if (!run.startsWith("/") && (parts.length < 3 || (parts.length === 3 && !fileName))) return run;
  if (parts.every((part) => /^[\d.]*$/.test(part))) return run;
  return parts.pop() ?? "";
}

function cleanMarkupForSpeech(text: string, stripProsody: boolean): string {
  // Fenced code is never read out; inline code keeps its words.
  const words = splitCodeBlocks(text).outside.replace(/`([^`]*)`/g, "$1");
  let out = withLinkTitles(words).replace(MOOD_TAG_RE, " ");
  if (stripProsody) {
    out = out.replace(PROSODY_MARKER_RE, " ");
  }
  return out
    .replace(/https?:\/\/\S+/g, " a link ")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~|>#]/g, "")
    // File paths are noise aloud; keep the last part, which is usually the name that matters.
    .replace(/(?<![\w./-])[\w.-]*(?:\/[\w.-]+)+/g, spokenPath)
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Makes one piece of reply text speakable. Returns "" when nothing in it should be spoken. */
export function cleanForSpeech(text: string): string {
  return cleanMarkupForSpeech(text, true);
}

export interface ProsodyScriptOptions {
  lateNight?: boolean;
  baseDurationMs?: number;
  /** Optional `UserVocalTone` from the user's last spoken utterance for empathetic delivery. */
  userVocalTone?: UserVocalTone;
  /** Optional `CompanionState` mood/energy snapshot modulating vocal cadence and gain. */
  companionState?: Pick<CompanionStateData, "mood" | "energy"> | null;
}

export interface ProsodyPlan {
  speakText: string;
  /** What `[mood:warm]` and its kind asked for; whether it counts is for the talker to say. */
  hints: SpeechHint[];
  gainScale: number;
  speedScale: number;
  pausesMs: number[];
  leadingPauseMs: number;
  trailingPauseMs: number;
  gestureHints: Gesture[];
  cues: ExpressiveCueFrame[];
}

/**
 * Parses expressive vocal directives (`[pause 400ms]`, `[sigh]`, `[whisper]`, `[emphasis]`,
 * `[quiet]`, plus `lateNight`, `userVocalTone`, and `companionState` modulation) into clean
 * spoken text + synchronized avatar cues. Guarantees prosody markers never leak into `speakText`.
 */
export function parseProsodyScript(
  script: string,
  options: ProsodyScriptOptions = {},
): ProsodyPlan {
  const { text, hints } = takeHints(withLinkTitles(script));
  const pausesMs: number[] = [];
  const gestureSet = new Set<Gesture>();
  const cues: ExpressiveCueFrame[] = [];
  let gainScale = options.lateNight ? 0.55 : 1.0;
  let speedScale = 1.0;
  let leadingPauseMs = 0;
  let trailingPauseMs = 0;

  const speakText = cleanForSpeech(text);
  const totalMs = Math.max(400, options.baseDurationMs ?? speakText.length * 55);

  let match: RegExpExecArray | null;
  const tagScanner = new RegExp(PROSODY_MARKER_RE.source, "gi");
  while ((match = tagScanner.exec(text)) !== null) {
    const token = (match[1] ?? "").toLowerCase().trim();
    const frac = text.length > 0 ? match.index / text.length : 0;
    const timeMs = Math.round(frac * totalMs);

    if (token.startsWith("pause")) {
      const msMatch = /(\d+)(ms|s)/i.exec(token);
      const rawVal = msMatch?.[1] ? Number.parseInt(msMatch[1], 10) : 350;
      const ms = msMatch?.[2]?.toLowerCase() === "s" ? rawVal * 1000 : rawVal;
      const clampedMs = Math.max(100, Math.min(2500, ms));
      pausesMs.push(clampedMs);
      const beforeWords = /[\p{L}\p{N}]/u.test(cleanForSpeech(text.slice(0, match.index)));
      const afterWords = /[\p{L}\p{N}]/u.test(
        cleanForSpeech(text.slice(match.index + match[0].length)),
      );
      if (!beforeWords) {
        leadingPauseMs = Math.min(2500, leadingPauseMs + clampedMs);
      } else if (!afterWords) {
        trailingPauseMs = Math.min(2500, trailingPauseMs + clampedMs);
      }
      cues.push({
        timeMs,
        durationMs: clampedMs,
        rmsEnergy: 0,
        pitchHz: 0,
        pitchNorm: 0,
        emphasis: 0,
        pause: true,
        laugh: 0,
        eyebrowRaise: 0.1,
        headTiltDeg: 3,
        nodDrive: 0,
        postureEnergy: 0.85,
      });
    } else if (token === "sigh") {
      gainScale = Math.min(gainScale, 0.72);
      speedScale *= 0.92;
      gestureSet.add("perk");
      cues.push({
        timeMs,
        durationMs: 420,
        rmsEnergy: 0.04,
        pitchHz: 155,
        pitchNorm: 0.2,
        emphasis: 0.15,
        pause: false,
        laugh: 0,
        eyebrowRaise: 0.25,
        headTiltDeg: -6,
        nodDrive: 0.15,
        postureEnergy: 0.78,
      });
    } else if (token === "whisper" || token === "quiet") {
      gainScale = Math.min(gainScale, token === "whisper" ? 0.48 : 0.62);
      speedScale *= token === "whisper" ? 0.9 : 0.94;
      cues.push({
        timeMs,
        durationMs: 500,
        rmsEnergy: 0.025,
        pitchHz: 165,
        pitchNorm: 0.24,
        emphasis: 0.2,
        pause: false,
        laugh: 0,
        eyebrowRaise: 0.35,
        headTiltDeg: 5,
        nodDrive: 0.1,
        postureEnergy: 0.8,
      });
    } else if (token === "emphasis") {
      if (!options.lateNight) {
        gainScale = Math.min(1.12, gainScale * 1.08);
      }
      speedScale *= 1.04;
      gestureSet.add("nod");
      cues.push({
        timeMs,
        durationMs: 320,
        rmsEnergy: 0.14,
        pitchHz: 255,
        pitchNorm: 0.52,
        emphasis: 0.9,
        pause: false,
        laugh: 0,
        eyebrowRaise: 0.75,
        headTiltDeg: 4,
        nodDrive: 0.72,
        postureEnergy: 1.28,
      });
    }
  }

  // Empathetic modulation from the user's last spoken vocal tone (local-only).
  switch (options.userVocalTone) {
    case "whisper":
      gainScale = Math.min(gainScale, 0.56);
      speedScale *= 0.94;
      break;
    case "rushed":
      speedScale *= 1.08;
      break;
    case "tired":
      speedScale *= 0.92;
      gainScale = Math.min(gainScale, 0.85);
      break;
    case "upbeat":
      speedScale *= 1.05;
      if (!options.lateNight) gainScale = Math.min(1.08, gainScale * 1.03);
      break;
    case "neutral":
    default:
      break;
  }

  // Gentle modulation from local CompanionState affect (energy + mood).
  if (options.companionState) {
    if (options.companionState.energy === "bright") {
      speedScale *= 1.03;
    } else if (options.companionState.energy === "low") {
      speedScale *= 0.95;
      gainScale *= 0.94;
    }
    if (options.companionState.mood === "playful" || options.companionState.mood === "proud") {
      speedScale *= 1.02;
    } else if (
      options.companionState.mood === "concerned" ||
      options.companionState.mood === "calm"
    ) {
      speedScale *= 0.96;
      gainScale *= 0.95;
    }
  }

  const maxGain = options.lateNight ? 0.55 : 1.2;
  gainScale = Math.max(0.35, Math.min(maxGain, gainScale));
  speedScale = Math.max(0.75, Math.min(1.3, speedScale));

  return {
    speakText,
    hints,
    gainScale: Number(gainScale.toFixed(2)),
    speedScale: Number(speedScale.toFixed(3)),
    pausesMs,
    leadingPauseMs,
    trailingPauseMs,
    gestureHints: [...gestureSet],
    cues,
  };
}

/** Abbreviations whose full stop does not end a sentence. */
const NOT_SENTENCE_END = /(?:\b(?:Mr|Mrs|Ms|Dr|vs|etc|e\.g|i\.e|approx|No)|\d)\.$/i;
const ABBREV_BEFORE_COMMA = /\b(?:e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr)\.,$/i;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHAR_RE = /[\p{L}\p{N}'’-]/u;
const CLAUSE_CONJUNCTIONS = new Set([
  "and",
  "but",
  "so",
  "because",
  "while",
  "although",
  "though",
  "however",
  "which",
  "then",
  "or",
  "yet",
  "since",
  "unless",
]);

export interface SentenceSplitterOptions {
  /**
   * Incremental first-clause flush mode: emits Clause 0 cleanly at a natural pause
   * (`, ; : — –` or clause conjunction after `minFirstClauseWords`..`maxFirstClauseWords`
   * words, or CJK `、，；：`) while the LLM is still streaming so TTS synthesis overlaps
   * token generation. Subsequent clauses wait for full sentence boundaries so prosody
   * remains smooth. Defaults to `false` on standalone `SentenceSplitter` for legacy parity.
   */
  firstClauseFlush?: boolean;
  /** Minimum spoken words before flushing Clause 0 early (default 4). */
  minFirstClauseWords?: number;
  /** Preferred upper spoken-word window for conjunction flush (default 6). */
  maxFirstClauseWords?: number;
  /**
   * Aggressive first-clause fallback word cap when streaming an unpunctuated first sentence
   * with no comma/conjunction (default 9; set 0 to disable). Slashes voice TTFB without waiting
   * for a full multi-clause reply.
   */
  maxFirstClauseFallbackWords?: number;
  /** Minimum CJK characters before flushing Clause 0 at `、，；：` (default 4). */
  minFirstClauseCjkChars?: number;
  /** Keep `[pause ...]`, `[sigh]`, `[whisper]`, `[emphasis]`, `[quiet]` tags for `Speaker` prosody parsing. */
  preserveProsodyTags?: boolean;
}

/**
 * Collects streamed text and hands back whole sentences as they complete. A sentence
 * ends at . ! ? … or a line break, once the following character has arrived.
 * When `firstClauseFlush: true`, Clause 0 flushes early at a natural comma/pause/conjunction
 * boundary while the LLM is still streaming so TTS overlaps token generation.
 */
export class SentenceSplitter {
  private readonly firstClauseFlush: boolean;
  private readonly minFirstClauseWords: number;
  private readonly maxFirstClauseWords: number;
  private readonly maxFirstClauseFallbackWords: number;
  private readonly minFirstClauseCjkChars: number;
  private readonly preserveProsodyTags: boolean;
  private pending = "";
  private insideCode = false;
  private emittedFirstClause = false;
  private cutEarly = false;

  constructor(options: SentenceSplitterOptions = {}) {
    this.firstClauseFlush = options.firstClauseFlush === true;
    this.minFirstClauseWords = Math.max(2, Math.trunc(options.minFirstClauseWords ?? 4));
    this.maxFirstClauseWords = Math.max(
      this.minFirstClauseWords,
      Math.trunc(options.maxFirstClauseWords ?? 6),
    );
    const rawFallback = options.maxFirstClauseFallbackWords;
    this.maxFirstClauseFallbackWords =
      rawFallback === 0
        ? 0
        : Math.max(this.maxFirstClauseWords + 1, Math.trunc(rawFallback ?? 9));
    this.minFirstClauseCjkChars = Math.max(2, Math.trunc(options.minFirstClauseCjkChars ?? 4));
    this.preserveProsodyTags = options.preserveProsodyTags === true;
  }

  /** Adds text and returns the sentences (or Clause 0) that are now complete. */
  push(delta: string): string[] {
    this.pending += delta;
    const sentences: string[] = [];
    let first = false;
    for (;;) {
      const { cut, early } = this.findBoundary();
      if (cut === -1) break;
      const sentence = this.pending.slice(0, cut);
      this.pending = this.pending.slice(cut);
      this.collect(sentence, sentences);
      if (early && sentences.length === 1) first = true;
    }
    this.cutEarly = first;
    return sentences;
  }

  /**
   * Whether the first piece the last `push` gave back was cut out of a sentence to be heard
   * sooner, so the same sentence goes on after it.
   */
  get cutFirstPieceEarly(): boolean {
    return this.cutEarly;
  }

  /**
   * Takes the beginning off a sentence that is still being written, up to where `endOf` says it
   * ends (-1 for nowhere). Null when there is nothing to take, or when it would tear a link or
   * code apart, whose markup is only known once it is complete.
   */
  takeBeginning(endOf: (written: string) => number): string | null {
    if (this.insideCode || /[`[]/.test(this.pending)) return null;
    const cut = endOf(this.pending);
    if (cut <= 0) return null;
    const beginning = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    const sentences: string[] = [];
    this.collect(beginning, sentences);
    return sentences[0] ?? null;
  }

  /** Call at the end of the reply for whatever is left. */
  flush(): string[] {
    const sentences: string[] = [];
    this.collect(this.pending, sentences);
    this.pending = "";
    this.insideCode = false;
    this.emittedFirstClause = false;
    return sentences;
  }

  /** Resets splitter state for a fresh turn without reallocating. */
  reset(): void {
    this.pending = "";
    this.insideCode = false;
    this.emittedFirstClause = false;
  }

  /**
   * Whether a fenced block is open: it has begun and not yet closed. A fence still waiting in the
   * pending text (no sentence end after it yet) counts, so a closing fence is seen as closing.
   */
  get insideBlock(): boolean {
    const waiting = this.pending.split("```").length - 1;
    return waiting % 2 === 1 ? !this.insideCode : this.insideCode;
  }

  /** Whether part of a sentence is still waiting for its end. */
  get holdsText(): boolean {
    return this.pending.trim() !== "";
  }

  private collect(raw: string, into: string[]): void {
    // Track code fences across sentences, so a block of code is skipped as a whole.
    const fences = raw.split("```").length - 1;
    const wasInside = this.insideCode;
    if (fences % 2 === 1) this.insideCode = !this.insideCode;
    if (wasInside && fences === 0) return;
    const body = wasInside ? raw.slice(raw.indexOf("```") + 3) : raw;
    const speakable = cleanForSpeech(body);
    if (!/[\p{L}\p{N}]/u.test(speakable)) return;
    const emitted = this.preserveProsodyTags ? cleanMarkupForSpeech(body, false) : speakable;
    if (emitted) {
      into.push(emitted);
      this.emittedFirstClause = true;
    }
  }

  private findSentenceBoundary(): number {
    for (let i = 0; i < this.pending.length - 1; i++) {
      const char = this.pending[i] ?? "";
      const next = this.pending[i + 1] ?? "";
      if (char === "\n") return i + 1;
      // Full-width punctuation ends a sentence by itself; closing quotes after it belong to it.
      if ("。！？".includes(char)) {
        if ("」』”’）)".includes(next)) continue;
        return i + 1;
      }
      if ("」』”".includes(char) && "。！？".includes(this.pending[i - 1] ?? "")) return i + 1;
      if (!".!?…".includes(char) || !/\s/.test(next)) continue;
      if (char === "." && NOT_SENTENCE_END.test(this.pending.slice(0, i + 1))) continue;
      return i + 1;
    }
    return -1;
  }

  private findFirstClauseBoundary(limit: number): number {
    const fenceIdx = this.pending.indexOf("```");
    const maxIdx = Math.min(
      limit,
      fenceIdx === -1 ? this.pending.length : fenceIdx,
    );
    if (maxIdx <= 0) return -1;

    let wordCount = 0;
    let cjkCount = 0;
    let inWord = false;
    let wordStart = -1;
    let sawClausePunctuation = false;
    let i = 0;

    while (i < maxIdx) {
      const char = this.pending[i] ?? "";
      const hasNext = i + 1 < this.pending.length;
      const next = hasNext ? (this.pending[i + 1] ?? "") : "";

      // Skip mood tags `[[happy]]` and prosody directives `[pause 300ms]` / `[whisper]`
      // so directive brackets are never counted as spoken words or split mid-tag.
      if (char === "[") {
        const rest = this.pending.slice(i);
        const moodMatch = /^\[\[[a-z]{3,12}\]\]/i.exec(rest);
        if (moodMatch) {
          inWord = false;
          i += moodMatch[0].length;
          continue;
        }
        const prosodyMatch = /^\[(pause\s+\d+(?:ms|s)|sigh|whisper|emphasis|quiet)\]/i.exec(rest);
        if (prosodyMatch) {
          inWord = false;
          i += prosodyMatch[0].length;
          continue;
        }
      }

      if (CJK_CHAR_RE.test(char)) {
        cjkCount += 1;
        inWord = false;
        if (cjkCount >= Math.max(16, this.minFirstClauseCjkChars * 3) && hasNext) {
          return i + 1;
        }
      } else if (WORD_CHAR_RE.test(char)) {
        if (!inWord) {
          inWord = true;
          wordStart = i;
          wordCount += 1;
        }
      } else {
        if (char === "," || char === ";" || char === ":" || char === "—" || char === "–") {
          sawClausePunctuation = true;
        }
        if (inWord) {
          // A word just finished at `i`: check if it is a clause conjunction after 4-6 words,
          // or if an unpunctuated first clause hit the aggressive word cap while still streaming.
          if (/\s/.test(char)) {
            const word = this.pending.slice(wordStart, i).toLowerCase();
            const wordsBefore = wordCount - 1;
            if (
              wordStart > 0 &&
              wordsBefore >= this.minFirstClauseWords &&
              wordsBefore <= this.maxFirstClauseWords &&
              CLAUSE_CONJUNCTIONS.has(word)
            ) {
              return wordStart;
            }
            if (
              !sawClausePunctuation &&
              this.maxFirstClauseFallbackWords > 0 &&
              wordCount >= this.maxFirstClauseFallbackWords
            ) {
              return i + 1;
            }
          }
          inWord = false;
        }

        // CJK natural clause pause (`、，；：`): flush immediately once enough CJK characters have arrived.
        if ("、，；：".includes(char)) {
          if (hasNext && "」』”’）)".includes(next)) {
            i += 1;
            continue;
          }
          if (cjkCount >= this.minFirstClauseCjkChars) {
            return i + 1;
          }
        }
        if ("」』”".includes(char) && "、，；：".includes(this.pending[i - 1] ?? "")) {
          if (cjkCount >= this.minFirstClauseCjkChars) {
            return i + 1;
          }
        }

        // Latin pause punctuation (`, ; :` followed by whitespace, or em/en-dash `— –` outside digit ranges).
        if (hasNext && (char === "," || char === ";" || char === ":") && /\s/.test(next)) {
          if (
            wordCount >= this.minFirstClauseWords &&
            !(char === "," && ABBREV_BEFORE_COMMA.test(this.pending.slice(0, i + 1)))
          ) {
            return i + 1;
          }
        }
        if (hasNext && (char === "—" || char === "–")) {
          const prev = i > 0 ? (this.pending[i - 1] ?? "") : "";
          const numericRange = /\d/.test(prev) && /\d/.test(next);
          if (!numericRange && wordCount >= this.minFirstClauseWords) {
            return i + 1;
          }
        }
      }
      i += 1;
    }

    return -1;
  }

  private findBoundary(): { cut: number; early: boolean } {
    const sentCut = this.findSentenceBoundary();
    if (this.firstClauseFlush && !this.emittedFirstClause && !this.insideCode) {
      const clauseLimit = sentCut === -1 ? this.pending.length : sentCut;
      const clauseCut = this.findFirstClauseBoundary(clauseLimit);
      if (clauseCut !== -1) return { cut: clauseCut, early: clauseCut !== sentCut };
    }
    return { cut: sentCut, early: false };
  }
}

// --- Dual-Language Voice Mode (Spoken Target Language + User-Language Subtitles) ---

export interface DualLanguageConfig {
  enabled: boolean;
  /** Language synthesized aloud through TTS (e.g. "ja"). */
  spokenLanguage: LanguageCode;
  /** Language displayed on-screen as subtitles (e.g. "en"). */
  subtitleLanguage: LanguageCode;
}

export interface DualLanguageSubtitlePair {
  index: number;
  spokenText: string;
  spokenLanguage: LanguageCode;
  subtitleText: string;
  subtitleLanguage: LanguageCode;
}

/**
 * Generates a concise system instruction instructing the LLM to emit synchronized
 * `<speak>...</speak><sub>...</sub>` pairs when Dual-Language Voice Mode is active.
 */
export function buildDualLanguagePromptDirective(config: DualLanguageConfig): string {
  if (!config.enabled || config.spokenLanguage === config.subtitleLanguage) return "";
  const spoken = LANGUAGES[config.spokenLanguage].voiceName;
  const sub = LANGUAGES[config.subtitleLanguage].voiceName;
  return (
    `Dual-Language Voice Mode is active: write each spoken line as ` +
    `<speak>${spoken} line</speak><sub>${sub} subtitle</sub> so the avatar speaks natural ${spoken} ` +
    `while displaying accurate ${sub} subtitles.`
  );
}

const DUAL_TAG_PAIR_RE =
  /<speak>\s*([\s\S]*?)\s*<\/speak>\s*<(?:sub|subtitle)>\s*([\s\S]*?)\s*<\/(?:sub|subtitle)>/gi;
const DUAL_BRACKET_PAIR_RE =
  /\[VOICE\]\s*([\s\S]*?)\s*\[\/VOICE\]\s*\[SUB\]\s*([\s\S]*?)\s*\[\/SUB\]/gi;

function stripDualLanguageTags(text: string): string {
  return text
    .replace(/<\/?(?:speak|sub|subtitle)>/gi, " ")
    .replace(/\[\/?(?:VOICE|SUB)\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses a complete reply into synchronized spoken + subtitle pairs for Dual-Language Voice Mode.
 * Supports `<speak>...</speak><sub>...</sub>`, `[VOICE]...[/VOICE][SUB]...[/SUB]`, and
 * graceful fallback when tags are omitted.
 */
export function parseDualLanguageReply(
  rawText: string,
  config: DualLanguageConfig,
): DualLanguageSubtitlePair[] {
  const pairs: DualLanguageSubtitlePair[] = [];
  const pushPair = (rawSpoken: string, rawSub: string): void => {
    const spokenText = cleanForSpeech(stripDualLanguageTags(rawSpoken));
    const subtitleText = stripDualLanguageTags(rawSub)
      .replace(/\[\[[a-z]{3,12}\]\]/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!spokenText && !subtitleText) return;
    pairs.push({
      index: pairs.length,
      spokenText: spokenText || cleanForSpeech(subtitleText),
      spokenLanguage: config.spokenLanguage,
      subtitleText: subtitleText || spokenText,
      subtitleLanguage: config.subtitleLanguage,
    });
  };

  let match: RegExpExecArray | null;
  const xmlScanner = new RegExp(DUAL_TAG_PAIR_RE.source, "gi");
  while ((match = xmlScanner.exec(rawText)) !== null) {
    pushPair(match[1] ?? "", match[2] ?? "");
  }
  if (pairs.length > 0) return pairs;

  const bracketScanner = new RegExp(DUAL_BRACKET_PAIR_RE.source, "gi");
  while ((match = bracketScanner.exec(rawText)) !== null) {
    pushPair(match[1] ?? "", match[2] ?? "");
  }
  if (pairs.length > 0) return pairs;

  // Fallback: untagged text becomes both spoken and subtitle segments cleanly without leaking tags.
  const clean = stripDualLanguageTags(rawText);
  const splitter = new SentenceSplitter();
  const sentences = [...splitter.push(clean), ...splitter.flush()];
  for (const s of sentences) {
    pushPair(s, s);
  }
  return pairs;
}

/**
 * Streaming segmenter for Dual-Language Voice Mode: emits complete spoken+subtitle pairs
 * as soon as each `</sub>` (or `[/SUB]`) closing tag arrives, and flushes any untagged
 * remainder cleanly at end-of-turn.
 */
export class DualLanguageSegmenter {
  private readonly config: DualLanguageConfig;
  private buffer = "";
  private nextIndex = 0;
  private sawTaggedPair = false;

  constructor(config: DualLanguageConfig) {
    this.config = config;
  }

  push(delta: string): DualLanguageSubtitlePair[] {
    if (!delta) return [];
    this.buffer += delta;
    const emitted: DualLanguageSubtitlePair[] = [];

    for (;;) {
      const xmlMatch = new RegExp(DUAL_TAG_PAIR_RE.source, "i").exec(this.buffer);
      const bracketMatch = new RegExp(DUAL_BRACKET_PAIR_RE.source, "i").exec(this.buffer);
      const chosen =
        xmlMatch && bracketMatch
          ? xmlMatch.index <= bracketMatch.index
            ? xmlMatch
            : bracketMatch
          : xmlMatch ?? bracketMatch;
      if (!chosen) break;

      this.sawTaggedPair = true;
      const rawSpoken = chosen[1] ?? "";
      const rawSub = chosen[2] ?? "";
      const spokenText = cleanForSpeech(stripDualLanguageTags(rawSpoken));
      const subtitleText = stripDualLanguageTags(rawSub)
        .replace(/\[\[[a-z]{3,12}\]\]/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (spokenText || subtitleText) {
        emitted.push({
          index: this.nextIndex++,
          spokenText: spokenText || cleanForSpeech(subtitleText),
          spokenLanguage: this.config.spokenLanguage,
          subtitleText: subtitleText || spokenText,
          subtitleLanguage: this.config.subtitleLanguage,
        });
      }
      this.buffer = this.buffer.slice(chosen.index + chosen[0].length);
    }

    return emitted;
  }

  flush(): DualLanguageSubtitlePair[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (!rest) return [];
    const parsed = parseDualLanguageReply(rest, this.config);
    return parsed.map((pair) => ({
      ...pair,
      index: this.nextIndex++,
    }));
  }

  reset(): void {
    this.buffer = "";
    this.nextIndex = 0;
    this.sawTaggedPair = false;
  }

  get hasStructuredPairs(): boolean {
    return this.sawTaggedPair;
  }

  /** Whether part of a pair is still waiting for its end. */
  get holdsText(): boolean {
    return this.buffer.trim() !== "";
  }
}
