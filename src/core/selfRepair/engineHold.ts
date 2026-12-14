/**
 * G23's engine hold: her built-in engine answers in place of a `llama-server` that would not start.
 * In memory for this run, and kept across restarts with the server's fingerprint, so a restart with
 * the same server holds again at once (no failed turn first). A server that reads differently, a
 * different server, or none found, and the hold is forgotten and the server tried again. Never a
 * settings change of his.
 *
 * The kept copy holds the binary's real path for the fingerprint: it stays here, never in what she
 * says or shows (sealed, like the repair journal).
 */
import { z } from "zod";
import type { EncryptedStore } from "../encryptedStore.ts";
import { SealedDocument } from "../sealedFile.ts";
import {
  fingerprintsMatch,
  readServerFingerprint,
  type ServerFingerprint,
} from "./serverFingerprint.ts";

export interface EngineHold {
  /** When the server would not start and she moved to the built-in engine. */
  since: number;
  /** The server held against. Kept for the start-up check; never said or shown. */
  binaryPath: string;
  /** False when the server's fingerprint couldn't be read: held for this run only. */
  remembered: boolean;
}

/** What the start-up check found: held again, a server to try again, or no hold kept. */
export type EngineHoldAtStart = "held" | "changed" | "none";

const fingerprintSchema = z.object({
  version: z.string(),
  files: z.array(
    z.object({
      name: z.string(),
      realPath: z.string(),
      size: z.number().finite(),
      mtimeMs: z.number().finite(),
    }),
  ),
});

const keptSchema = z.object({
  since: z.number().finite(),
  binaryPath: z.string().min(1),
  fingerprint: fingerprintSchema,
});

type ReadFingerprint = (binaryPath: string) => Promise<ServerFingerprint | null>;

export class EngineHoldStore {
  private readonly file: string;
  private readonly readFingerprint: ReadFingerprint;
  private kept: SealedDocument;
  private held: EngineHold | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    file: string,
    readFingerprint: ReadFingerprint = (path) => readServerFingerprint(path),
    enc?: EncryptedStore | null,
  ) {
    this.file = file;
    this.readFingerprint = readFingerprint;
    this.kept = new SealedDocument(file, enc);
  }

  /** Seals the kept copy, as the repair journal is, once her data is open. */
  useEncryptedStore(enc: EncryptedStore): void {
    this.kept = new SealedDocument(this.file, enc);
  }

  /** The hold for this run, or null. */
  current(): EngineHold | null {
    return this.held;
  }

  /** Holds to the built-in engine against the server at `binaryPath`, and keeps it if it can. */
  hold(binaryPath: string, now: number): Promise<EngineHold> {
    return this.queue(async () => {
      const fingerprint = await this.readFingerprint(binaryPath);
      let remembered = false;
      if (fingerprint !== null) {
        try {
          await this.kept.write(JSON.stringify({ since: now, binaryPath, fingerprint }));
          remembered = true;
        } catch (error) {
          console.warn("[self-repair] the engine hold is for this run only:", errorText(error));
        }
      }
      this.held = { since: now, binaryPath, remembered };
      return this.held;
    });
  }

  /** Lets the hold go for this run only, keeping what is kept: a start that could not switch. */
  dropForThisRun(): void {
    this.held = null;
  }

  /** Lets the hold go: his Retry, his engine or brain setting, or a server found changed. */
  end(): Promise<void> {
    return this.queue(async () => {
      this.held = null;
      await this.forget();
    });
  }

  /**
   * At start: holds again when the kept hold is against `binaryPath` (the server auto would pick
   * now) and its fingerprint reads the same now. Otherwise forgets it, so the server is tried.
   */
  loadAtStart(binaryPath: string | null): Promise<EngineHoldAtStart> {
    return this.queue(async () => {
      let text: string | null;
      try {
        text = await this.kept.read();
      } catch (error) {
        console.warn("[self-repair] the kept engine hold did not open:", errorText(error));
        return "none";
      }
      if (text === null) return "none";
      const kept = parseKept(text);
      if (kept === null) {
        await this.forget();
        return "none";
      }
      if (
        binaryPath === null ||
        kept.binaryPath !== binaryPath ||
        !fingerprintsMatch(kept.fingerprint, await this.readFingerprint(binaryPath))
      ) {
        await this.forget();
        return "changed";
      }
      this.held = { since: kept.since, binaryPath, remembered: true };
      return "held";
    });
  }

  private async forget(): Promise<void> {
    try {
      await this.kept.remove();
    } catch (error) {
      console.warn("[self-repair] the kept engine hold could not be removed:", errorText(error));
    }
  }

  private queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

function parseKept(text: string): z.infer<typeof keptSchema> | null {
  try {
    const parsed = keptSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
