import type { EncryptedStore } from "./encryptedStore.ts";
import { SealedLog } from "./sealedFile.ts";
import { traceTools, traceWords, type TurnTrace } from "./trace.ts";
import { logOfWords, type WordsKept } from "./wordsKept.ts";

/**
 * The records of her replies, kept on disk when the user has asked for that: one JSON
 * object to a line, in a file only they can read. Written one after another in the
 * order the replies happened. A record that cannot be written is let go with one
 * warning; keeping records must never be what spoils a reply.
 *
 * Once `useEncryptedStore` has been called the records are sealed (see `SealedLog`): the
 * file is as private as the conversation itself, and is kept like it.
 */
export class TraceFile {
  private readonly log: SealedLog;
  private warned = false;

  constructor(file: string) {
    this.log = new SealedLog(file);
  }

  /**
   * Seals the records from now on, and any an older version left in plain text. With
   * `readOnly`, only reads them: nothing on disk is changed (see `SealedLog`).
   */
  async useEncryptedStore(
    enc: EncryptedStore,
    options: { readOnly?: boolean } = {},
  ): Promise<void> {
    try {
      await this.log.useEncryptedStore(enc, options);
    } catch (error) {
      console.warn("[trace] the earlier records of replies could not be sealed:", error);
    }
  }

  /** Adds a record to the end of the file. Returns at once. */
  append(trace: TurnTrace): void {
    void this.log.append(`${JSON.stringify(trace)}\n`).catch((error: unknown) => {
      if (!this.warned) {
        this.warned = true;
        console.warn("[trace] the record of a reply could not be written down:", error);
      }
    });
  }

  /** Every record kept, oldest first. */
  async readAll(): Promise<TurnTrace[]> {
    return (await this.log.readAll()) as TurnTrace[];
  }

  /** Deletes the file, once anything still being written to it has been. */
  clear(): Promise<void> {
    return this.log.clear().catch(() => undefined);
  }

  /** Resolves when everything handed over so far has been written. */
  whenWritten(): Promise<void> {
    return this.log.whenWritten();
  }

  readonly words: WordsKept = logOfWords<TurnTrace>(() => this.log, {
    words: traceWords,
    tools: traceTools,
    at: (trace) => trace.at,
  });
}
