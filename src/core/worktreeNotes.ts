import { asSettings, type StartSettings } from "./worktreeSettings.ts";

/**
 * What the app has to remember of workers' copies from one run to the next, and must not take
 * from a place that a worker can write in: which settings a project had before a worker started,
 * and which of the programs that they name now came up while one was at work.
 */

/** The app keeps it sealed with the owner's key. */
export const WORKER_COPIES_SEALED_FILE = "worker-copies.enc";

/** Where that is kept; a `SealedDocument` is one. */
export interface NoteStore {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /** What is there makes no sense: it is not to be written over, but moved aside. */
  keepAsideOnNextWrite?(): void;
}

/** The index git wrote when it made a copy, kept beside the copy. */
export interface StartIndex {
  sha256: string;
  /** When it was written: what is changed in the same second git has to read. */
  seconds: number;
}

export interface CopyNote {
  /** The repository's own folder, which all of a project's worktrees share. */
  commonDir: string;
  settings: StartSettings;
  index: StartIndex | null;
}

export interface ProjectNote {
  /** Fingerprints of programs that came up while a worker was at work: nobody knows whose. */
  suspects: readonly string[];
  /** And of those that the owner has said are his. */
  accepted: readonly string[];
}

export interface Notes {
  /** By the copy's folder. */
  readonly copies: Map<string, CopyNote>;
  /** By the repository's own folder. */
  readonly projects: Map<string, ProjectNote>;
}

export const NOTHING_NOTED: ProjectNote = { suspects: [], accepted: [] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readTable<T>(value: unknown, read: (one: unknown) => T | null): Map<string, T> {
  const out = new Map<string, T>();
  for (const [name, one] of Object.entries(isRecord(value) ? value : {})) {
    const known = read(one);
    if (known !== null) out.set(name, known);
  }
  return out;
}

function asCopyNote(value: unknown): CopyNote | null {
  if (!isRecord(value)) return null;
  const { commonDir, index } = value;
  const settings = asSettings(value["settings"]);
  if (typeof commonDir !== "string" || settings === null) return null;
  const { sha256, seconds } = isRecord(index) ? index : {};
  const isIndex = typeof sha256 === "string" && typeof seconds === "number";
  return { commonDir, settings, index: isIndex ? { sha256, seconds } : null };
}

function asProjectNote(value: unknown): ProjectNote | null {
  if (!isRecord(value)) return null;
  const { suspects, accepted } = value;
  if (!Array.isArray(suspects) || !Array.isArray(accepted)) return null;
  return { suspects: suspects.map(String), accepted: accepted.map(String) };
}

function parseNotes(text: string | null): Notes {
  const value: unknown = text === null ? null : JSON.parse(text);
  const { copies, projects } = isRecord(value) ? value : {};
  return {
    copies: readTable(copies, asCopyNote),
    projects: readTable(projects, asProjectNote),
  };
}

function textOf({ copies, projects }: Notes): string {
  return JSON.stringify({
    copies: Object.fromEntries(copies),
    projects: Object.fromEntries(projects),
  });
}

/**
 * Reads the notes anew each time, for another run of the app may be open and write to them too.
 * While there is no place to keep them, as when the owner's data is locked, they are kept for as
 * long as this run lasts, and go to that place with the first change after it is there.
 */
export class WorkerNotes {
  private readonly storeNow: () => NoteStore | null;
  private readonly unsaved: Array<(notes: Notes) => void> = [];
  private last: Promise<unknown> = Promise.resolve();

  constructor(storeNow: () => NoteStore | null = () => null) {
    this.storeNow = storeNow;
  }

  read(): Promise<Notes> {
    return this.inTurn(async () => (await this.load()).notes);
  }

  /** `change` may be called more than once, each time on the notes as they are by then. */
  change(change: (notes: Notes) => void): Promise<void> {
    return this.inTurn(async () => {
      this.unsaved.push(change);
      const { store, notes } = await this.load();
      if (store === null) return;
      // One that fails is made again with the next change.
      await store.write(textOf(notes)).then(
        () => this.unsaved.splice(0),
        () => undefined,
      );
    });
  }

  private async load(): Promise<{ store: NoteStore | null; notes: Notes }> {
    const store = this.storeNow();
    // Notes that can't be read are as good as none: the copies are then taken with more care.
    const text = await store?.read().catch(() => null);
    let notes: Notes;
    try {
      notes = parseNotes(text ?? null);
    } catch {
      store?.keepAsideOnNextWrite?.();
      notes = parseNotes(null);
    }
    for (const change of this.unsaved) change(notes);
    return { store, notes };
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.last.then(work);
    this.last = done.catch(() => undefined);
    return done;
  }
}
