export interface SearchableMemoryFields {
  text: string;
  points: readonly string[];
  tags: readonly string[];
  subject?: string;
  field?: string;
  value?: string;
}

export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = match[0];
    // CJK has no spaces: index overlapping pairs so partial phrases still match.
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word)) {
      const chars = [...word];
      if (chars.length === 1) tokens.push(word);
      for (let i = 0; i < chars.length - 1; i++) tokens.push(`${chars[i]}${chars[i + 1]}`);
    } else if (word.length > 1) {
      tokens.push(word);
    }
  }
  return tokens;
}

/** Everything about a memory that a search should match on. */
export function searchableText(memory: SearchableMemoryFields): string {
  return [
    memory.text,
    ...memory.points,
    ...memory.tags,
    ...(memory.subject ? [memory.subject] : []),
    ...(memory.field ? [memory.field] : []),
    ...(memory.value ? [memory.value] : []),
  ].join(" ");
}
