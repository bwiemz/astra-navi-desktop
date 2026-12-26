import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { replaceInternalCaptain } from "./characterLayer.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { Initiative, ShipEvent } from "./initiative.ts";
import { SealedDocument } from "./sealedFile.ts";
import { listOfWords, readIfBusyBefore, type WordsKept } from "./wordsKept.ts";

/**
 * Noticing habits. Each time she does a kind of task she already has a note for, the
 * time is written down. When the same task has been asked for on several different
 * days at about the same time of day, that is a routine, and she may offer (once) to
 * take it on: a daily reminder, or having it ready.
 */

const WINDOW_DAYS = 14;
const MIN_DAYS = 3;
/** How far from the usual time an occurrence may be and still belong to the routine. */
const SPREAD_MINUTES = 90;
const KEPT_PER_TASK = 30;

const FileSchema = z.object({
  version: z.literal(1),
  /** Times each task was done, by the id of its skill note. */
  seen: z.record(z.string(), z.object({ title: z.string(), at: z.array(z.string()) })),
  /** Tasks already offered as routines, so she asks only once. */
  offered: z.array(z.string()),
});
type RoutineFile = z.infer<typeof FileSchema>;

export interface Routine {
  /** The id of the skill note the routine is about. */
  id: string;
  title: string;
  /** The usual time of day, as "09:15". */
  usualTime: string;
  /** On how many different days of the last two weeks it was done near that time. */
  days: number;
}

/**
 * 1-shot habit -> human-ratified `WorkflowRunner` skill offer (`SA-3` Calm Tactical Whisper #3).
 * Never auto-executes; fires at most once per routine via `RoutineWatch.markOffered()`.
 */
export interface RoutineWorkflowOffer {
  routineId: string;
  title: string;
  usualTime: string;
  days: number;
  suggestedSkillSlug: string;
  /** Always true: human ratification is strictly required before saving or running. */
  readonly requiresHumanRatification: true;
  /** Always false: a noticed habit NEVER auto-executes without explicit approval. */
  readonly autoExecute: false;
  event: ShipEvent;
}

function slugifyRoutineTitle(title: string, fallbackId: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || `routine-${fallbackId.replace(/[^a-z0-9_-]/gi, "").slice(0, 24) || "skill"}`;
}

/** The middle of a set of times of day, where 23:50 and 00:10 are twenty minutes apart. */
function usualMinute(minutes: readonly number[]): number {
  let x = 0;
  let y = 0;
  for (const minute of minutes) {
    const angle = (minute / 1440) * 2 * Math.PI;
    x += Math.cos(angle);
    y += Math.sin(angle);
  }
  const mean = (Math.atan2(y, x) / (2 * Math.PI)) * 1440;
  return Math.round((mean + 1440) % 1440);
}

function apart(a: number, b: number): number {
  const gap = Math.abs(a - b) % 1440;
  return Math.min(gap, 1440 - gap);
}

export class RoutineWatch {
  private readonly file: string;
  /** With an `EncryptedStore` what was noticed is kept sealed, as `routines.enc`. */
  private readonly sealed: SealedDocument | null;
  private data: RoutineFile = { version: 1, seen: {}, offered: [] };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(file: string, options: { encryptedStore?: EncryptedStore } = {}) {
    this.file = file;
    this.sealed = options.encryptedStore ? new SealedDocument(file, options.encryptedStore) : null;
  }

  async load(): Promise<void> {
    try {
      const text = this.sealed ? await this.sealed.read() : await readFile(this.file, "utf8");
      if (text === null) return;
      let parsed: ReturnType<typeof FileSchema.safeParse> | null;
      try {
        parsed = FileSchema.safeParse(JSON.parse(text));
      } catch {
        parsed = null;
      }
      if (parsed?.success) {
        this.data = parsed.data;
      } else {
        // It opened but is not something she can read (damaged, or written by a newer
        // version): she starts with nothing noticed, and the next save keeps his copy aside.
        this.sealed?.keepAsideOnNextWrite();
        console.warn(
          "[routines] what was noticed so far could not be read; it is kept aside and she starts with nothing.",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[routines] could not read what was noticed so far:", error);
      }
    }
  }

  /** Writes down that a task was done at a certain time. */
  async note(id: string, title: string, at: string): Promise<void> {
    if (Number.isNaN(Date.parse(at))) return;
    const entry = this.data.seen[id] ?? { title, at: [] };
    entry.title = title;
    if (!entry.at.includes(at)) entry.at.push(at);
    entry.at = entry.at.slice(-KEPT_PER_TASK);
    this.data.seen[id] = entry;
    await this.persist();
  }

  /** Routines that have shown up and have not been offered yet. */
  found(now: Date = new Date()): Routine[] {
    const since = now.getTime() - WINDOW_DAYS * 86_400_000;
    const routines: Routine[] = [];
    for (const [id, entry] of Object.entries(this.data.seen)) {
      if (this.data.offered.includes(id)) continue;
      const times = entry.at.map((at) => new Date(at)).filter((date) => date.getTime() >= since);
      const minutes = times.map((date) => date.getHours() * 60 + date.getMinutes());
      if (minutes.length < MIN_DAYS) continue;
      const usual = usualMinute(minutes);
      const days = new Set(
        times
          .filter((_date, index) => apart(minutes[index] ?? 0, usual) <= SPREAD_MINUTES)
          .map((date) => date.toDateString()),
      );
      if (days.size < MIN_DAYS) continue;
      routines.push({
        id,
        title: entry.title,
        usualTime: `${String(Math.floor(usual / 60)).padStart(2, "0")}:${String(usual % 60).padStart(2, "0")}`,
        days: days.size,
      });
    }
    return routines;
  }

  /** Records that a routine was put to the user, so it is not brought up again. */
  async markOffered(id: string): Promise<void> {
    if (!this.data.offered.includes(id)) this.data.offered.push(id);
    await this.persist();
  }

  /** True when this routine has already been offered once. */
  wasOffered(id: string): boolean {
    return this.data.offered.includes(id);
  }

  /** Formats a 3x recurring manual task as a 1-click human-ratified `WorkflowRunner` skill offer. */
  static describeRoutine(routine: Routine, userAddress?: string): string {
    return describeRoutine(routine, userAddress);
  }

  /** Instance convenience wrapper for `describeRoutine()`. */
  describeRoutine(routine: Routine, userAddress?: string): string {
    return describeRoutine(routine, userAddress);
  }

  /**
   * Builds a 1-click human-ratified `WorkflowRunner` skill offer payload for a noticed routine.
   * Strictly sets `requiresHumanRatification: true` and `autoExecute: false`.
   */
  buildRatifiedWorkflowOffer(routine: Routine, userAddress?: string): RoutineWorkflowOffer {
    const safeTitle = routine.title.replace(/[\r\n\t]+/g, " ").replace(/["\u201c\u201d]/g, "'").trim();
    const suggestedSkillSlug = slugifyRoutineTitle(safeTitle, routine.id);
    const text = describeRoutine(routine, userAddress);
    const plain = `You've done "${safeTitle}" around ${routine.usualTime} on ${routine.days} days — save as a 1-click ratified WorkflowRunner skill (${suggestedSkillSlug})? (Requires your approval; never auto-runs.)`;
    return {
      routineId: routine.id,
      title: safeTitle,
      usualTime: routine.usualTime,
      days: routine.days,
      suggestedSkillSlug,
      requiresHumanRatification: true,
      autoExecute: false,
      event: {
        kind: "routine",
        proactiveCategory: "routine",
        urgency: "digestible",
        requested: false,
        outsideText: false,
        key: `routine-offer:${routine.id}`,
        text,
        plain,
      },
    };
  }

  /**
   * Raises 1-shot human-ratified `WorkflowRunner` skill offers for all unoffered routines via
   * `Initiative`, immediately marking each offered via `markOffered()` so it fires at most once
   * and NEVER auto-executes.
   */
  async offerPendingRoutines(
    initiative: Pick<Initiative, "raise">,
    options: { now?: Date; userAddress?: string } = {},
  ): Promise<RoutineWorkflowOffer[]> {
    const due = this.found(options.now ?? new Date());
    const offered: RoutineWorkflowOffer[] = [];
    for (const routine of due) {
      const offer = this.buildRatifiedWorkflowOffer(routine, options.userAddress);
      const accepted = initiative.raise(offer.event);
      if (accepted) {
        await this.markOffered(routine.id);
        offered.push(offer);
      }
    }
    return offered;
  }

  /** Forgets a task that no longer has a note. */
  async drop(id: string): Promise<void> {
    if (!(id in this.data.seen)) return;
    this.data.seen = Object.fromEntries(
      Object.entries(this.data.seen).filter(([key]) => key !== id),
    );
    await this.persist();
  }

  readonly words: WordsKept = listOfWords<readonly [string, { title: string; at: string[] }]>({
    ready: () => readIfBusyBefore(this.sealed, () => this.load()),
    all: () => Object.entries(this.data.seen),
    words: ([, { title }]) => [title],
    at: ([, { at }]) => at[0],
    remove: (gone) => {
      const ids = new Set([...gone].map(([id]) => id));
      this.data.seen = Object.fromEntries(
        Object.entries(this.data.seen).filter(([id]) => !ids.has(id)),
      );
      this.data.offered = this.data.offered.filter((id) => !ids.has(id));
    },
    save: () => this.save(),
    document: () => this.sealed,
  });

  private persist(): Promise<void> {
    return this.save().catch((error: unknown) => console.warn("[routines] could not save:", error));
  }

  private save(): Promise<void> {
    const payload = JSON.stringify(this.data);
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (this.sealed) {
          await this.sealed.write(payload);
          return;
        }
        await mkdir(dirname(this.file), { recursive: true });
        await writeFileDurably(this.file, payload);
      });
    return this.writeChain;
  }
}

/**
 * What she is told when a 3x recurring habit shows up, offering a 1-click human-ratified
 * `WorkflowRunner` skill (or daily reminder). Never auto-executes; fires at most once via
 * `RoutineWatch.markOffered()`.
 */
export function describeRoutine(routine: Routine, userAddress?: string): string {
  const lead = replaceInternalCaptain(
    `You have noticed a habit. On ${routine.days} different days in the last two weeks, around ${routine.usualTime}, Captain asked you to:`,
    userAddress,
  );
  const safeTitle = routine.title.replace(/[\r\n\t]+/g, " ").replace(/["\u201c\u201d]/g, "'").trim();
  const slug = slugifyRoutineTitle(safeTitle, routine.id);
  return `${lead} "${safeTitle}". Mention that you noticed, and offer in one or two sentences to save it as a 1-click human-ratified WorkflowRunner skill ("${slug}") or a daily reminder at that time. Ask for explicit human ratification first — NEVER auto-execute or activate it without confirmation.`;
}
