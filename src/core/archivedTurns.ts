import { SEALED_FIELD_PREFIX, turnFieldContext } from "./cryptoPrimitives.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { keptTextWithout, type ErasureMatcher } from "./memory/policy.ts";
import { tokenize } from "./memoryText.ts";
import type { HerStore } from "./store.ts";

/**
 * The past exchanges in her.db (`ConversationArchive`), as far as an erase and its preview deal
 * with them: both go by `findArchivedErasures`, so what he is shown is what goes.
 */

/** A past exchange is kept cut to these lengths, with "…" after what was cut. */
export const ARCHIVED_SAID_CHARS = 700;
export const ARCHIVED_REPLY_CHARS = 900;

export interface ArchivedWords {
  readonly said: string;
  readonly reply: string;
}

/** What an erase leaves of an exchange (`keptTextWithout` for its two texts); null when it goes. */
export function archivedWordsWithout<T extends ArchivedWords>(
  words: T,
  matcher: ErasureMatcher,
): T | ArchivedWords | null {
  const said = keptTextWithout(matcher, words.said, ARCHIVED_SAID_CHARS);
  const reply = keptTextWithout(matcher, words.reply, ARCHIVED_REPLY_CHARS);
  if (said === null || reply === null) return null;
  return said === words.said && reply === words.reply ? words : { said, reply };
}

/** What `turn_words` holds for an exchange, to find it by its words. */
export function turnSearchWords(
  enc: EncryptedStore | null,
  { said, reply }: ArchivedWords,
): string {
  const tokens = tokenize(`${said} ${reply}`);
  if (!enc) return `${said} ${reply} ${tokens.join(" ")}`.trim();
  return tokens
    .map((token) => enc.blindToken(token))
    .filter(Boolean)
    .join(" ");
}

interface StoredWords extends ArchivedWords {
  readonly id: number;
}

export interface ArchivedErasures {
  /** The exchanges that go. */
  readonly gone: readonly StoredWords[];
  /** Those that stay without the piece of a word they were cut off in, as they are to be. */
  readonly trimmed: readonly StoredWords[];
}

const isSealed = (value: string): boolean => value.startsWith(SEALED_FIELD_PREFIX);

export function findArchivedErasures(db: HerStore, matcher: ErasureMatcher): ArchivedErasures {
  const gone: StoredWords[] = [];
  const trimmed: StoredWords[] = [];
  if (matcher.tokens.length === 0 || !db.hasTable("turns")) return { gone, trimmed };
  const enc = db.getEncryptedStore();
  const open = (raw: string, id: number, column: "said" | "reply"): string | null => {
    if (typeof raw !== "string") return null;
    if (!isSealed(raw)) return raw;
    try {
      return enc?.openTurnField(raw, id, column) ?? null;
    } catch {
      return null;
    }
  };
  for (const row of db.all<StoredWords>("SELECT id, said, reply FROM turns")) {
    const { id } = row;
    const said = open(row.said, id, "said");
    const reply = open(row.reply, id, "reply");
    const words = { said: said ?? "", reply: reply ?? "" };
    const left = archivedWordsWithout(words, matcher);
    if (left === null) gone.push({ id, ...words });
    // One that does not open in full is not written afresh: that would lose what did not open.
    else if (left !== words && said !== null && reply !== null) trimmed.push({ id, ...left });
  }
  return { gone, trimmed };
}

/** Carries out what `findArchivedErasures` found, within the caller's transaction. */
export function applyArchivedErasures(db: HerStore, { gone, trimmed }: ArchivedErasures): void {
  if (gone.length === 0 && trimmed.length === 0) return;
  const enc = db.getEncryptedStore();
  const hasWords = db.hasTable("turn_words");
  for (const { id } of gone) db.run("DELETE FROM turns WHERE id = ?", id);
  if (hasWords) {
    for (const { id } of [...gone, ...trimmed]) {
      db.run("DELETE FROM turn_words WHERE rowid = ?", id);
    }
  }
  for (const words of trimmed) {
    const { id, said, reply } = words;
    db.run(
      "UPDATE turns SET said = ?, reply = ? WHERE id = ?",
      enc ? enc.sealField(said, turnFieldContext(id, "said")) : said,
      enc ? enc.sealField(reply, turnFieldContext(id, "reply")) : reply,
      id,
    );
    if (hasWords) {
      const found = turnSearchWords(enc, words);
      if (found) db.run("INSERT INTO turn_words (rowid, words) VALUES (?, ?)", id, found);
    }
  }
}
