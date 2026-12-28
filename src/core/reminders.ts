import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import { KeyUnavailableError, type EncryptedStore } from "./encryptedStore.ts";
import { SealedDocument, isTransientSealedReadError } from "./sealedFile.ts";
import { listOfWords, type WordsKept } from "./wordsKept.ts";

const ReminderSchema = z.object({
  id: z.string(),
  text: z.string(),
  /** When it is due, as an ISO time. */
  dueAt: z.string(),
  /** A daily reminder comes back at the same time tomorrow after it fires. */
  daily: z.boolean().default(false),
  createdAt: z.string(),
});
export type Reminder = z.infer<typeof ReminderSchema>;
const FileSchema = z.object({
  version: z.literal(1),
  reminders: z.array(ReminderSchema),
  /** Original local wall-clock times ("HH:MM") keyed by reminder id, preserved across spring-forward DST gaps. */
  dailyTimes: z.record(z.string(), z.string().regex(/^\d{2}:\d{2}$/)).optional(),
});

/**
 * The clock is looked at again at least this often. A single long timer would run late
 * after the computer sleeps, because timers do not count the time spent asleep.
 */
const CHECK_EVERY_MS = 30_000;
const LOAD_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 5_000, 10_000, 30_000] as const;

export interface WhenInput {
  /** "in 20 minutes": minutes from now. */
  in_minutes?: number;
  /** A clock time today ("17:30", "5:30pm") or a full date and time ("2026-11-21 09:00"). */
  at?: string;
}

/**
 * Works out the moment a reminder is for. A clock time that has already passed today
 * means tomorrow. Returns null when the input makes no sense.
 */
export function resolveWhen(when: WhenInput, now: Date): Date | null {
  return fromMinutes(when, now) ?? fromClock(when, now);
}

/** No reminder is set further ahead than this; a larger number is a slip, not a wish. */
const MAX_MINUTES_AHEAD = 366 * 24 * 60;

function fromMinutes(when: WhenInput, now: Date): Date | null {
  const minutes = when.in_minutes;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  if (minutes > MAX_MINUTES_AHEAD) return null;
  return new Date(now.getTime() + minutes * 60_000);
}

/**
 * True for a clock time that could be either half of the day: "5:30" with no am or pm
 * and an hour a twelve-hour clock also has. It is read as the twenty-four-hour clock
 * reads it; whoever set it should hear which that was.
 */
export function isAmbiguousClock(at: string | undefined): boolean {
  const clock = /^(?:(?:today|tomorrow)\s+(?:at\s+)?)?(\d{1,2})(?::\d{2})?$/i.exec(
    (at ?? "").trim(),
  );
  if (!clock) return false;
  const hours = Number(clock[1]);
  return hours >= 1 && hours <= 12;
}

function fromClock(when: WhenInput, now: Date): Date | null {
  const text = (typeof when.at === "string" ? when.at : "").trim();
  if (!text) return null;

  const clock = /^(?:(today|tomorrow)\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(text);
  if (clock) {
    const day = clock[1]?.toLowerCase();
    let hours = Number(clock[2]);
    const minutes = Number(clock[3] ?? "0");
    const half = clock[4]?.toLowerCase();
    if (half === "pm" && hours < 12) hours += 12;
    if (half === "am" && hours === 12) hours = 0;
    if (hours > 23 || minutes > 59) return null;
    const due = new Date(now);
    due.setHours(hours, minutes, 0, 0);
    if (day === "tomorrow") due.setDate(due.getDate() + 1);
    else if (due.getTime() <= now.getTime()) {
      // During a fall-back DST repeated hour (e.g. `now` is 01:15 EST and user says "1:45"),
      // `setHours` yields the first fold (01:45 EDT <= now); check if the second fold matches.
      const offsetShiftMin = now.getTimezoneOffset() - due.getTimezoneOffset();
      if (offsetShiftMin > 0) {
        const secondFold = new Date(due.getTime() + offsetShiftMin * 60_000);
        const matchesWall =
          secondFold.getFullYear() === due.getFullYear() &&
          secondFold.getMonth() === due.getMonth() &&
          secondFold.getDate() === due.getDate() &&
          secondFold.getHours() === hours &&
          secondFold.getMinutes() === minutes;
        if (matchesWall && secondFold.getTime() > now.getTime()) {
          return secondFold;
        }
      }
      // "Today at nine" said at ten cannot be kept; a bare "nine" means the next nine.
      if (day === "today") return null;
      due.setDate(due.getDate() + 1);
    }
    return due;
  }

  // The whole text must be the date and time: a trailing "pm" or time zone would be
  // dropped unnoticed otherwise, and the reminder set for another hour.
  const full = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (full) {
    const [year, month, day, hours, minutes] = full.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
      number,
    ];
    const due = new Date(year, month - 1, day, hours, minutes);
    // A date that does not exist (30 February, 25 o'clock) rolls over to one that does.
    const real =
      due.getFullYear() === year &&
      due.getMonth() === month - 1 &&
      due.getDate() === day &&
      due.getHours() === hours &&
      due.getMinutes() === minutes;
    return !real || due.getTime() <= now.getTime() ? null : due;
  }
  return null;
}

/**
 * How far apart "in N minutes" and "at HH:MM" may be and still mean the same moment:
 * a tenth of the wait, but never less than two minutes or more than fifteen. A slip of
 * five minutes is nothing in a reminder for this evening and a great deal in a
 * twelve-minute timer.
 */
function sameMomentMs(minutes: number): number {
  return Math.min(15, Math.max(2, minutes * 0.1)) * 60_000;
}

export type Settled = { due: Date } | { problem: string };

/**
 * Decides the moment when a model has filled in both ways of saying it, which the
 * local models always do: their tool calls must name every field, so "at 8 tomorrow"
 * arrives with a guessed number of minutes beside it, and "in 90 minutes" with a
 * guessed clock time. One of the two is what the user said and the other is sums done
 * in her head. When they roughly agree, the one that looks like what a person says
 * wins; when they do not, nothing is set and she is told to choose.
 */
export function settleWhen(
  when: WhenInput & { daily?: boolean },
  now: Date,
  /** The tool her problem text tells her to call again; `move` must never name set_reminder. */
  tool: "set_reminder" | "move" = "set_reminder",
): Settled {
  const byMinutes = fromMinutes(when, now);
  const byClock = fromClock(when, now);
  if (!byMinutes && !byClock) {
    return {
      problem:
        'That time could not be understood. Give in_minutes (and leave at empty), or give at as "17:30", "tomorrow 8:00" or "2026-11-21 09:00" (and set in_minutes to 0).',
    };
  }
  if (!byMinutes || !byClock) return { due: (byMinutes ?? byClock) as Date };
  // A daily reminder is for a time of day, so the clock time is the one that was meant.
  if (when.daily === true) return { due: byClock };
  if (Math.abs(byMinutes.getTime() - byClock.getTime()) > sameMomentMs(when.in_minutes ?? 0)) {
    // From a move, "call set_reminder again" would make a second reminder and leave the old one.
    const [done, again] =
      tool === "move"
        ? ["moved", "Call reminders again with the same move id and"]
        : ["set", "Call set_reminder again with"];
    return {
      problem: `Nothing was ${done}: in_minutes (${when.in_minutes}, which is ${stamp(byMinutes)}) and at (${stamp(byClock)}) are different times. ${again} only the one Captain actually said: for "in N minutes" leave at empty; for a clock time or a date set in_minutes to 0.`,
    };
  }
  // People say "in 20 minutes" and "at half past five": round numbers. The other value
  // is her arithmetic, and that is the one that tends to be a little off.
  const minutes = when.in_minutes ?? 0;
  const roundMinutes = Number.isInteger(minutes) && (minutes <= 10 || minutes % 5 === 0);
  const roundClock = byClock.getMinutes() % 5 === 0;
  return { due: roundClock && !roundMinutes ? byClock : byMinutes };
}

function stamp(date: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * Reminders and timers. They are kept on disk, so one set before a restart still fires
 * after it, and one that came due while the app was closed is delivered at the next start.
 */
export class ReminderStore {
  private readonly file: string;
  /** With an `EncryptedStore` the reminders are kept sealed, as `reminders.enc`. */
  private readonly sealed: SealedDocument | null;
  private readonly onDue: (reminder: Reminder, lateByMs: number) => void;
  /** The store's one clock, in ms: firing, the timer, `createdAt` and moves all read it. */
  private readonly nowMs: () => number;
  /** Saves one payload; by default the file, sealed or plain. */
  private readonly write: (payload: string) => Promise<void>;
  private readonly onChange: () => void;
  private reminders: Reminder[] = [];
  private dailyTimes = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryAttempt = 0;
  private loadDeferred = false;
  private writeChain: Promise<void> = Promise.resolve();
  private started = false;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private readonly loadRetryDelaysMs: readonly number[];

  constructor(
    file: string,
    onDue: (reminder: Reminder, lateByMs: number) => void,
    options: {
      encryptedStore?: EncryptedStore;
      /** The clock, as `Date.now` reads it (the default). */
      now?: () => number;
      /** The save seam, for tests; nothing in src passes it. */
      write?: (payload: string) => Promise<void>;
      /** The list is another one now: one was set, moved, deleted or said. */
      onChange?: () => void;
      /** Bounded backoff schedule for retrying transient startup lock errors. */
      loadRetryDelaysMs?: readonly number[];
    } = {},
  ) {
    this.file = file;
    this.sealed = options.encryptedStore ? new SealedDocument(file, options.encryptedStore) : null;
    this.onDue = onDue;
    // Read Date.now at each call, not once here, so a clock faked after construction still counts.
    this.nowMs = options.now ?? (() => Date.now());
    this.write = options.write ?? ((payload) => this.writeFile(payload));
    this.onChange = options.onChange ?? (() => undefined);
    this.loadRetryDelaysMs = options.loadRetryDelaysMs ?? LOAD_RETRY_DELAYS_MS;
  }

  /** The store's clock, for a caller that settles a time against it. */
  now(): Date {
    return new Date(this.nowMs());
  }

  /** Lazily loads saved reminders once so CLI or early-startup writes never overwrite existing entries. */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk()
        .then(() => {
          this.loaded = true;
          this.loadDeferred = false;
          this.retryAttempt = 0;
          this.clearRetryTimer();
          if (this.started) {
            this.schedule();
          }
        })
        .finally(() => {
          this.loadPromise = null;
        });
    }
    await this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    try {
      const text = this.sealed ? await this.sealed.read() : await readFile(this.file, "utf8");
      if (text !== null) {
        let parsed: ReturnType<typeof FileSchema.safeParse> | null;
        try {
          parsed = FileSchema.safeParse(JSON.parse(text));
        } catch {
          parsed = null;
        }
        if (parsed?.success) {
          this.reminders = parsed.data.reminders;
          this.dailyTimes.clear();
          if (parsed.data.dailyTimes) {
            const validIds = new Set(this.reminders.map((r) => r.id));
            for (const [id, wall] of Object.entries(parsed.data.dailyTimes)) {
              if (validIds.has(id)) this.dailyTimes.set(id, wall);
            }
          }
          // Backfill wall-clock anchors for legacy daily reminders written before `dailyTimes`.
          for (const reminder of this.reminders) {
            if (!reminder.daily || this.dailyTimes.has(reminder.id)) continue;
            const d = new Date(Date.parse(reminder.dueAt));
            if (Number.isFinite(d.getTime())) {
              const two = (n: number): string => String(n).padStart(2, "0");
              this.dailyTimes.set(reminder.id, `${two(d.getHours())}:${two(d.getMinutes())}`);
            }
          }
        } else {
          // It opened but is not something she can read (damaged, or written by a newer
          // version): she starts with none, and the next save keeps his copy beside the new one.
          console.warn("[reminders] the saved reminders are not readable; starting with none.");
          this.sealed?.keepAsideOnNextWrite();
        }
      }
    } catch (error) {
      if (error instanceof KeyUnavailableError || isTransientSealedReadError(error)) {
        // Keep `loaded = false` so callers retry once the lock clears instead of overwriting with empty state.
        this.loadDeferred = true;
        console.warn("[reminders] saved reminders temporarily unreadable; will retry.", error);
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[reminders]", error);
    }
  }

  /** Loads saved reminders and starts watching the clock. */
  async start(): Promise<void> {
    try {
      await this.ensureLoaded();
    } catch (error) {
      console.warn("[reminders] initial load deferred after transient error:", error);
    }
    this.started = true;
    if (!this.loaded && this.loadDeferred) {
      this.scheduleLoadRetry();
      return;
    }
    this.schedule();
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.clearRetryTimer();
  }

  dispose(): void {
    this.stop();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private scheduleLoadRetry(): void {
    this.clearRetryTimer();
    if (!this.started || this.loaded) return;
    const capDelay =
      this.loadRetryDelaysMs.length > 0
        ? (this.loadRetryDelaysMs[this.loadRetryDelaysMs.length - 1] ?? 30_000)
        : 30_000;
    const delay =
      this.retryAttempt < this.loadRetryDelaysMs.length
        ? (this.loadRetryDelaysMs[this.retryAttempt] ?? capDelay)
        : capDelay;
    if (this.retryAttempt === this.loadRetryDelaysMs.length) {
      console.warn(
        `[reminders] transient lock persists; continuing background retries every ${delay} ms.`,
      );
    }
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.retryDeferredLoad();
    }, delay);
    this.retryTimer.unref?.();
  }

  private async retryDeferredLoad(): Promise<void> {
    if (!this.started || this.loaded) return;
    try {
      await this.ensureLoaded();
    } catch {
      if (this.started && !this.loaded) {
        this.scheduleLoadRetry();
      }
      return;
    }
    if (!this.started) return;
    this.fire();
  }

  /** Waits for any in-flight disk persistence triggered by firing or updates to settle. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  list(): Reminder[] {
    return [...this.reminders].sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  }

  async add(text: string, due: Date, daily = false): Promise<Reminder> {
    await this.ensureLoaded();
    const trimmed = tidyText(text);
    if (!trimmed) throw new Error("A reminder needs to say what it is for.");
    const two = (n: number): string => String(n).padStart(2, "0");
    const reminder: Reminder = {
      id: randomBytes(3).toString("hex"),
      text: trimmed,
      dueAt: due.toISOString(),
      daily,
      createdAt: this.now().toISOString(),
    };
    this.reminders.push(reminder);
    if (daily) {
      this.dailyTimes.set(reminder.id, `${two(due.getHours())}:${two(due.getMinutes())}`);
    }
    try {
      await this.persist();
    } catch (error) {
      // Not saved means not set: do not leave a reminder that vanishes on restart.
      this.reminders = this.reminders.filter((other) => other.id !== reminder.id);
      this.dailyTimes.delete(reminder.id);
      throw error;
    }
    this.schedule();
    return reminder;
  }

  /** The time of day a daily one is set for, "HH:MM": one that was put off comes back to it. */
  usualTime(id: string): string | undefined {
    return this.dailyTimes.get(id);
  }

  /** Throws when that cannot be saved: then the reminder is still there, and still said. */
  async cancel(id: string): Promise<boolean> {
    await this.ensureLoaded();
    const reminder = this.reminders.find((other) => other.id === id);
    if (!reminder) return false;
    const usual = this.dailyTimes.get(id);
    this.reminders = this.reminders.filter((other) => other !== reminder);
    this.dailyTimes.delete(id);
    try {
      await this.persist();
    } catch (error) {
      this.reminders.push(reminder);
      if (usual !== undefined) this.dailyTimes.set(id, usual);
      this.schedule();
      throw error;
    }
    this.schedule();
    return true;
  }

  /**
   * Moves a reminder to a new time, new words, or both. It keeps its id, `createdAt` and
   * whether it repeats; blank words keep the old words. Not saved means not moved.
   * With `onlyNext` a daily one is put off this once and comes back at its usual time.
   */
  async reschedule(
    id: string,
    change: { due?: Date; text?: string; onlyNext?: boolean },
  ): Promise<{ ok: true; reminder: Reminder } | { ok: false; reason: "not-found" | "not-saved" }> {
    await this.ensureLoaded();
    // A one-off that has fired is gone from the list, so it is not found, never re-added.
    const reminder = this.reminders.find((other) => other.id === id);
    if (!reminder) return { ok: false, reason: "not-found" };
    const before = { dueAt: reminder.dueAt, text: reminder.text };
    const prevDailyTime = this.dailyTimes.get(id);
    const two = (n: number): string => String(n).padStart(2, "0");
    const after = {
      dueAt: change.due ? change.due.toISOString() : reminder.dueAt,
      text: tidyText(change.text ?? "") || reminder.text,
    };
    reminder.dueAt = after.dueAt;
    reminder.text = after.text;
    if (reminder.daily && change.due && change.onlyNext !== true) {
      this.dailyTimes.set(id, `${two(change.due.getHours())}:${two(change.due.getMinutes())}`);
    }
    try {
      await this.persist();
    } catch {
      // fire() may have delivered it while the write was out: a one-off is then gone and a
      // daily one has moved on to tomorrow. Put the old values back only if it is untouched.
      const still = this.reminders.find((other) => other.id === id);
      if (still && still.dueAt === after.dueAt && still.text === after.text) {
        still.dueAt = before.dueAt;
        still.text = before.text;
        if (prevDailyTime !== undefined) this.dailyTimes.set(id, prevDailyTime);
        else this.dailyTimes.delete(id);
      }
      this.schedule();
      // The disk may now hold neither; save what is kept. Queued before returning, so the
      // caller's flush() waits for it.
      void this.persist().catch((error: unknown) =>
        console.warn("[reminders] could not save:", error),
      );
      return { ok: false, reason: "not-saved" };
    }
    this.schedule();
    return { ok: true, reminder: { ...reminder } };
  }

  /** Delivers everything that is due, then waits for the next one. */
  private fire(): void {
    const now = this.nowMs();
    const due = this.reminders.filter((reminder) => Date.parse(reminder.dueAt) <= now);
    for (const reminder of due) {
      const dueAt = Date.parse(reminder.dueAt);
      if (reminder.daily) {
        // Anchor to the original wall-clock time (`dailyTime`) so spring-forward DST gaps
        // never permanently shift future occurrences by +1 hour, and jump close to `now`
        // so large forward clock jumps never spin for years.
        const orig = new Date(dueAt);
        let savedDailyTime = this.dailyTimes.get(reminder.id);
        if (!savedDailyTime && Number.isFinite(orig.getTime())) {
          const two = (n: number): string => String(n).padStart(2, "0");
          savedDailyTime = `${two(orig.getHours())}:${two(orig.getMinutes())}`;
          this.dailyTimes.set(reminder.id, savedDailyTime);
        }
        const match = savedDailyTime ? /^(\d{2}):(\d{2})$/.exec(savedDailyTime) : null;
        const targetH = match ? Number(match[1]) : orig.getHours();
        const targetM = match ? Number(match[2]) : orig.getMinutes();
        const anchor = new Date(Math.max(dueAt, now - 86_400_000));
        let year = anchor.getFullYear();
        let month = anchor.getMonth();
        // From the day it was due on: one put off past midnight still comes that evening.
        let day = anchor.getDate();
        let next = new Date(year, month, day, targetH, targetM, 0, 0);
        while (next.getTime() <= now) {
          day += 1;
          next = new Date(year, month, day, targetH, targetM, 0, 0);
          year = next.getFullYear();
          month = next.getMonth();
          day = next.getDate();
        }
        reminder.dueAt = next.toISOString();
      } else {
        this.reminders = this.reminders.filter((other) => other.id !== reminder.id);
        this.dailyTimes.delete(reminder.id);
      }
      try {
        this.onDue({ ...reminder, dueAt: new Date(dueAt).toISOString() }, now - dueAt);
      } catch (error) {
        // One reminder that could not be told must not stop the clock for the rest.
        console.warn("[reminders] a reminder could not be delivered:", error);
      }
    }
    if (due.length > 0) {
      void this.persist().catch((error: unknown) =>
        console.warn("[reminders] could not save:", error),
      );
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.started) return;
    const next = this.reminders.reduce<number | null>((soonest, reminder) => {
      const at = Date.parse(reminder.dueAt);
      return soonest === null || at < soonest ? at : soonest;
    }, null);
    if (next === null) return;
    const wait = Math.max(0, Math.min(next - this.nowMs(), CHECK_EVERY_MS));
    this.timer = setTimeout(() => this.fire(), wait);
  }

  readonly words: WordsKept = listOfWords<Reminder>({
    ready: () => this.ensureLoaded(),
    all: () => this.reminders,
    words: (reminder) => [reminder.text],
    at: (reminder) => reminder.createdAt,
    remove: (gone) => {
      this.reminders = this.reminders.filter((reminder) => !gone.has(reminder));
      for (const { id } of gone) this.dailyTimes.delete(id);
      this.schedule();
    },
    save: () => this.persist(),
    document: () => this.sealed,
  });

  /** Saves the list as it is now, after any save already under way, whether or not that failed. */
  private persist(): Promise<void> {
    const payload = JSON.stringify(
      {
        version: 1,
        reminders: this.reminders,
        ...(this.dailyTimes.size > 0 ? { dailyTimes: Object.fromEntries(this.dailyTimes) } : {}),
      },
      null,
      2,
    );
    const saved = this.writeChain.catch(() => undefined).then(() => this.write(payload));
    this.writeChain = saved;
    // Also when it could not be saved: one that is due is gone all the same, and a change that
    // was taken back may have been seen in between.
    void saved.then(this.onChange, this.onChange);
    return saved;
  }

  private async writeFile(payload: string): Promise<void> {
    if (this.sealed) {
      await this.sealed.write(payload);
      return;
    }
    await mkdir(dirname(this.file), { recursive: true });
    await writeFileDurably(this.file, payload);
  }
}

/** Words as a reminder keeps them: one line, at most 300 characters; "" when there are none. */
function tidyText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}
