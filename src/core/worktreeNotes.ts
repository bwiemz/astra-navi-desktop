import { KeyUnavailableError } from "./encryptedStore.ts";
import { asNotedProcess, type NotedProcess } from "./processStamp.ts";
import { isTransientSealedReadError } from "./sealedFile.ts";
import { asSettings, type StartSettings } from "./worktreeSettings.ts";

/**
 * What the app has to remember of workers' copies from one run to the next, and must not take
 * from a place that a worker can write in: which settings a project had before a worker started,
 * and which merge was being written into the owner's folder.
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

/**
 * A merge that is being written into a folder of the owner's. It is noted before the first file is
 * touched, and taken out once his branch has moved or the folder is as it was, so one that is
 * still there was cut short (`CopyMerger.settle`).
 */
export interface MergeStep {
  missionId: string;
  /** The copy that it is from. */
  worktreePath: string;
  /** The repository's own folder. */
  commonDir: string;
  /** The branch the owner's folder is on; null when its HEAD is detached. */
  branch: string | null;
  /** The commits that the folder is on before the step and after it. */
  before: string;
  after: string;
  /** The SHA-256 of all that the folder's index lists after it, by `git ls-files -s -z`. */
  listed: string;
  /** Set once it is to be taken back, whatever is there by then. */
  isGoingBack: boolean;
  /** The commit with what was shown of the copy, and where the copy itself was then. */
  shown: string;
  copy: { head: string; onOwnBranch: boolean };
  /** When it began, in milliseconds, and the run of the app that makes it. */
  at: number;
  app: NotedProcess | null;
}

export interface Notes {
  /** By the copy's folder. */
  readonly copies: Map<string, CopyNote>;
  /** By the owner's folder. */
  readonly steps: Map<string, MergeStep>;
}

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

function asMergeStep(value: unknown): MergeStep | null {
  if (!isRecord(value)) return null;
  const { missionId, worktreePath, commonDir, branch, isGoingBack, at } = value;
  const { before, after, listed, shown } = value;
  const app = asNotedProcess(value["app"]);
  const { head, onOwnBranch } = isRecord(value["copy"]) ? value["copy"] : {};
  const isNumber = (one: unknown): one is string =>
    typeof one === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(one);
  if (typeof missionId !== "string" || typeof worktreePath !== "string") return null;
  if (typeof commonDir !== "string" || (branch !== null && typeof branch !== "string")) return null;
  if (!isNumber(before) || !isNumber(after) || !isNumber(listed)) return null;
  if (!isNumber(shown) || !isNumber(head) || typeof at !== "number") return null;
  return {
    missionId,
    worktreePath,
    commonDir,
    branch,
    before,
    after,
    listed,
    isGoingBack: isGoingBack === true,
    shown,
    copy: { head, onOwnBranch: onOwnBranch === true },
    at,
    app,
  };
}

function parseNotes(text: string | null): Notes {
  const value: unknown = text === null ? null : JSON.parse(text);
  const { copies, steps } = isRecord(value) ? value : {};
  return { copies: readTable(copies, asCopyNote), steps: readTable(steps, asMergeStep) };
}

function textOf({ copies, steps }: Notes): string {
  return JSON.stringify({
    copies: Object.fromEntries(copies),
    steps: Object.fromEntries(steps),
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

  /** `isKnown` is false while nobody can say what is noted, as when the owner's data is locked. */
  read(): Promise<Notes & { isKnown: boolean }> {
    return this.inTurn(async () => {
      const { notes, isKnown } = await this.load();
      return { ...notes, isKnown };
    });
  }

  /** `change` may be called more than once, each time on the notes as they are by then. */
  change(change: (notes: Notes) => void): Promise<void> {
    return this.inTurn(async () => {
      this.unsaved.push(change);
      const { store, notes, isKnown } = await this.load();
      // What is there but can't be read now would be written over.
      if (store === null || !isKnown) return;
      // One that fails is made again with the next change.
      await store.write(textOf(notes)).then(
        () => this.unsaved.splice(0),
        () => undefined,
      );
    });
  }

  private async load(): Promise<{ store: NoteStore | null; notes: Notes; isKnown: boolean }> {
    const store = this.storeNow();
    let isKnown = store !== null;
    const text = await store?.read().catch((error: unknown) => {
      // Notes that are damaged are lost.
      isKnown = !(error instanceof KeyUnavailableError || isTransientSealedReadError(error));
      return null;
    });
    let notes: Notes;
    try {
      notes = parseNotes(text ?? null);
    } catch {
      store?.keepAsideOnNextWrite?.();
      notes = parseNotes(null);
    }
    for (const change of this.unsaved) change(notes);
    return { store, notes, isKnown };
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.last.then(work);
    this.last = done.catch(() => undefined);
    return done;
  }
}
