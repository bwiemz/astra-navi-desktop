import { dirname, join } from "node:path";
import { z } from "zod";
import type { EncryptedStore } from "../encryptedStore.ts";
import { SealedDocument } from "../sealedFile.ts";

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const FORGETS_LEFT_SEALED_FILE = "forget-later.enc";

const ForgetLeftSchema = z.object({
  /** When he said the message, and when he asked (ms) for it to be forgotten. */
  since: z.string(),
  until: z.number(),
  /** Digests of what other stores make of its words (`marksOfMessage`): the words are not kept. */
  marks: z.array(z.string()).optional(),
  left: z.array(z.string()).min(1),
});
/** What a "forget that last message" still has to do. */
export type ForgetLeft = z.infer<typeof ForgetLeftSchema>;

const ForgetsLeftSchema = z.object({ version: z.literal(1), forgets: z.array(ForgetLeftSchema) });

function parsed(text: string): readonly ForgetLeft[] | null {
  try {
    return ForgetsLeftSchema.parse(JSON.parse(text)).forgets;
  } catch {
    return null;
  }
}

/**
 * Keeps each "forget that last message" that a busy file held up, `forget-later.enc` beside the
 * saved conversation, so that closing her does not end it. There is no such file otherwise.
 */
export class ForgetsLeft {
  private readonly document: SealedDocument;
  /** What the file holds; undefined until it was read. */
  private saved: string | null | undefined;
  private forgets: readonly ForgetLeft[] = [];

  constructor(conversationFile: string, enc?: EncryptedStore | null) {
    this.document = new SealedDocument(join(dirname(conversationFile), "forget-later.json"), enc);
  }

  /** What an earlier run left, once. Throws while the file can't be read. */
  async takeUp(): Promise<readonly ForgetLeft[]> {
    if (this.saved !== undefined) return [];
    let text: string | null = null;
    try {
      text = await this.document.read();
    } catch (error) {
      if (this.document.hasTransientReadFailure()) throw error;
      console.warn("[brain] what was left to forget did not open:", error);
    }
    const forgets = text === null ? [] : parsed(text);
    if (forgets === null) {
      console.warn("[brain] what was left to forget is not in a form this version reads.");
      this.document.keepAsideOnNextWrite();
    }
    // Now, as a copy set aside is one that forgetting all conversations deletes.
    await this.document.setAside();
    this.saved = forgets === null ? null : text;
    this.forgets = forgets ?? [];
    return this.forgets;
  }

  /** Throws while that can't be written, or what is there was not read: it is not written over. */
  async keep(forgets: readonly ForgetLeft[]): Promise<void> {
    if (this.saved === undefined) {
      throw new Error(`"${this.document.sealedName}" was not read yet.`);
    }
    const text = forgets.length > 0 ? JSON.stringify({ version: 1, forgets }) : null;
    if (text === this.saved) return;
    if (text === null) await this.document.remove();
    else await this.document.write(text);
    this.saved = text;
    this.forgets = forgets;
  }

  /** Whether the next start goes on with the message said at that time. */
  goesOnWith(since: string | undefined): boolean {
    return this.forgets.some((forget) => forget.since === since);
  }
}
