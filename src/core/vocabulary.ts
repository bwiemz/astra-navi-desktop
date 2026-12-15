import { z } from "zod";

/** Words he taught her in settings: how they are spelled, misheard and said. */
export const MAX_VOCABULARY_ENTRIES = 200;

// Control characters and line breaks are refused in every field.
const noControl = (s: string): boolean => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s);
const field = (max: number) =>
  z.string().trim().min(1).max(max).refine(noControl, "No control characters or line breaks.");

export const VocabularyEntrySchema = z.object({
  id: z.string().min(1).max(80).refine(noControl),
  term: field(40),
  heardAs: z.array(field(40)).min(1).max(5),
  sayAs: field(60).optional(),
  addedBy: z.literal("settings"),
  addedAt: z.string().min(1).max(40).refine(noControl),
});

export type VocabularyEntry = z.infer<typeof VocabularyEntrySchema>;

interface Span {
  start: number;
  end: number;
  entry: VocabularyEntry;
  replacement: string;
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const WORDCH = /[\p{L}\p{N}]/u;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-word matcher: words joined by runs of whitespace, bounded by non-letters/digits. */
function latinMatcher(form: string): RegExp {
  const words = form.trim().split(/\s+/).map(escapeRe);
  const body = words.join("\\s+");
  const first = [...form.trim()][0] ?? "";
  const last = [...form.trim()].at(-1) ?? "";
  // A form that starts or ends on a symbol ("c++") must not be the front of a longer run of it ("c+++").
  const before = WORDCH.test(first) ? "" : `(?<!${escapeRe(first)})`;
  const after = WORDCH.test(last) ? "" : `(?!${escapeRe(last)})`;
  return new RegExp(`(?<![\\p{L}\\p{N}])${before}${body}${after}(?![\\p{L}\\p{N}])`, "giu");
}

function segmentBoundaries(text: string, language: string | undefined): Set<number> {
  const locale = KANA.test(text) ? "ja" : language === "ja" || language === "zh" ? language : "zh";
  const bounds = new Set<number>();
  for (const s of new Intl.Segmenter(locale, { granularity: "word" }).segment(text)) {
    bounds.add(s.index);
    bounds.add(s.index + s.segment.length);
  }
  return bounds;
}

function findSpans(
  text: string,
  pairs: readonly { entry: VocabularyEntry; form: string; replacement: string }[],
  language: string | undefined,
): Span[] {
  let bounds: Set<number> | undefined;
  const spans: Span[] = [];
  for (const { entry, form, replacement } of pairs) {
    const f = form.trim();
    if (f === "") continue;
    if (CJK.test(f)) {
      bounds ??= segmentBoundaries(text, language);
      for (let i = text.indexOf(f); i !== -1; i = text.indexOf(f, i + 1)) {
        if (bounds.has(i) && bounds.has(i + f.length)) {
          spans.push({ start: i, end: i + f.length, entry, replacement });
        }
      }
    } else {
      for (const m of text.matchAll(latinMatcher(f))) {
        spans.push({ start: m.index, end: m.index + m[0].length, entry, replacement });
      }
    }
  }
  // Left to right, longest first at a position, never overlapping.
  spans.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const kept: Span[] = [];
  let at = 0;
  for (const s of spans) {
    if (s.start < at) continue;
    kept.push(s);
    at = s.end;
  }
  return kept;
}

function rebuild(text: string, spans: readonly Span[]): string {
  let out = "";
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start) + s.replacement;
    at = s.end;
  }
  return out + text.slice(at);
}

/** Replace his misheard forms with the term. One pass; the replacement is never re-matched. */
export function correctTranscript(
  text: string,
  entries: readonly VocabularyEntry[],
  language?: string,
): { text: string; changed: boolean; hits: VocabularyEntry[] } {
  const pairs = entries
    .filter((e) => !e.term.includes("://"))
    .flatMap((entry) => entry.heardAs.map((form) => ({ entry, form, replacement: entry.term })));
  const spans = findSpans(text, pairs, language);
  if (spans.length === 0) return { text, changed: false, hits: [] };
  const out = rebuild(text, spans);
  // An entry is a hit only where its span really changed the text.
  const changedSpans = spans.filter((s) => text.slice(s.start, s.end) !== s.replacement);
  return { text: out, changed: out !== text, hits: [...new Set(changedSpans.map((s) => s.entry))] };
}

/** Respell terms for her voice only, using each entry's sayAs exactly as written. */
export function sayAsFor(
  text: string,
  entries: readonly VocabularyEntry[],
  language?: string,
): string {
  const pairs = entries.flatMap((entry) =>
    entry.sayAs === undefined ? [] : [{ entry, form: entry.term, replacement: entry.sayAs }],
  );
  return rebuild(text, findSpans(text, pairs, language));
}
