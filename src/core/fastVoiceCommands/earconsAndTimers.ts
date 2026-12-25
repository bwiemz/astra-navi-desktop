import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "../durableFile.ts";
import { SealedDocument } from "../sealedFile.ts";
import { floatToPcm16le } from "../voice/pcm16.ts";
import { listOfWords, readIfBusyBefore, type WordsKept } from "../wordsKept.ts";
import type {
  ActiveVoiceTimer,
  EarconKind,
  FastVoiceTimerManagerOptions,
  PreRenderedEarcon,
} from "./types.ts";

export const FAST_VOICE_EARCON_SAMPLE_RATE = 24_000;

interface ToneSegment {
  freqHz: number;
  durationMs: number;
  gain: number;
  gapAfterMs?: number;
}

const EARCON_RECIPES: Readonly<Record<EarconKind, readonly ToneSegment[]>> = {
  confirm: [
    { freqHz: 587.33, durationMs: 42, gain: 0.22, gapAfterMs: 12 },
    { freqHz: 880.0, durationMs: 68, gain: 0.24 },
  ],
  timer_set: [
    { freqHz: 523.25, durationMs: 36, gain: 0.2, gapAfterMs: 10 },
    { freqHz: 659.25, durationMs: 36, gain: 0.22, gapAfterMs: 10 },
    { freqHz: 783.99, durationMs: 60, gain: 0.24 },
  ],
  stopped: [
    { freqHz: 523.25, durationMs: 44, gain: 0.22, gapAfterMs: 10 },
    { freqHz: 349.23, durationMs: 70, gain: 0.22 },
  ],
  muted: [{ freqHz: 329.63, durationMs: 65, gain: 0.2 }],
  status: [
    { freqHz: 493.88, durationMs: 45, gain: 0.2, gapAfterMs: 12 },
    { freqHz: 659.25, durationMs: 55, gain: 0.2 },
  ],
  timer_expired: [
    { freqHz: 880.0, durationMs: 65, gain: 0.26, gapAfterMs: 28 },
    { freqHz: 1046.5, durationMs: 65, gain: 0.26, gapAfterMs: 28 },
    { freqHz: 1318.5, durationMs: 95, gain: 0.28 },
  ],
};

const earconCache = new Map<EarconKind, PreRenderedEarcon>();

function synthesizeEarcon(kind: EarconKind): PreRenderedEarcon {
  const sampleRate = FAST_VOICE_EARCON_SAMPLE_RATE;
  const recipe = EARCON_RECIPES[kind];
  const totalMs = recipe.reduce((acc, seg) => acc + seg.durationMs + (seg.gapAfterMs ?? 0), 0);
  const totalSamples = Math.max(1, Math.round((totalMs / 1000) * sampleRate));
  const samples = new Float32Array(totalSamples);

  let cursor = 0;
  for (const seg of recipe) {
    const count = Math.max(1, Math.round((seg.durationMs / 1000) * sampleRate));
    const fadeSamples = Math.min(Math.floor(count / 3), Math.round(0.008 * sampleRate));
    for (let i = 0; i < count && cursor + i < totalSamples; i += 1) {
      let env = 1;
      if (i < fadeSamples) env = i / Math.max(1, fadeSamples);
      else if (i > count - fadeSamples) env = (count - i) / Math.max(1, fadeSamples);
      const t = i / sampleRate;
      const fundamental = Math.sin(2 * Math.PI * seg.freqHz * t);
      const harmonic = 0.22 * Math.sin(2 * Math.PI * seg.freqHz * 2 * t);
      samples[cursor + i] = (fundamental + harmonic) * seg.gain * env;
    }
    cursor += count + Math.round(((seg.gapAfterMs ?? 0) / 1000) * sampleRate);
  }

  const pcm16le = floatToPcm16le(samples);
  return {
    kind,
    sampleRate,
    channels: 1,
    samples,
    pcm16le,
    durationMs: totalMs,
  };
}

/** Returns a pre-rendered, in-memory cached PCM16 earcon cue with zero disk/model latency. */
export function getFastVoiceEarcon(kind: EarconKind): PreRenderedEarcon {
  let cached = earconCache.get(kind);
  if (!cached) {
    cached = synthesizeEarcon(kind);
    earconCache.set(kind, cached);
  }
  return cached;
}

/** Pre-warms every fast-voice PCM16 earcon cue into RAM so first-sound latency is sub-millisecond. */
export function warmFastVoiceEarcons(): void {
  const kinds: readonly EarconKind[] = [
    "confirm",
    "timer_set",
    "stopped",
    "muted",
    "status",
    "timer_expired",
  ];
  for (const kind of kinds) {
    getFastVoiceEarcon(kind);
  }
}

// ---------- Durable local timer manager ----------

const TimerSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(80),
  durationMs: z.number().finite().positive(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

const TimerFileSchema = z.object({
  version: z.literal(1),
  timers: z.array(TimerSchema),
});

export const MAX_ACTIVE_TIMERS = 32;
export const MAX_TIMER_DURATION_MS = 24 * 60 * 60 * 1000;
export const MIN_TIMER_DURATION_MS = 1_000;
const TIMER_POLL_CAP_MS = 30_000;

function labelWords(label: string): string[] {
  return label
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);
}

/** True when the name's words appear together, as whole words, in the label ("pasta" in "pasta sauce", never "tea" in "steak"). */
function labelContainsWords(label: string, name: string): boolean {
  const haystack = labelWords(label);
  const needle = labelWords(name);
  if (needle.length === 0) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    if (needle.every((word, k) => haystack[start + k] === word)) return true;
  }
  return false;
}

/**
 * The timers a spoken name means: an exact name first, else those whose name contains its words
 * as whole words. Status, cancel, edits and answers to "which one?" all match names this one way.
 */
export function timersNamed<T extends { label: string }>(active: readonly T[], name: string): T[] {
  const needle = name.trim().toLowerCase();
  if (!needle) return [...active];
  const exact = active.filter((t) => t.label.toLowerCase() === needle);
  return exact.length > 0 ? exact : active.filter((t) => labelContainsWords(t.label, needle));
}

/**
 * Durable timer manager for instant voice timer commands.
 * Persists active timers using `writeFileDurably` and emits live expiration alerts.
 */
export class FastVoiceTimerManager {
  private readonly options: FastVoiceTimerManagerOptions;
  private readonly sealed: SealedDocument | null;
  private timers: ActiveVoiceTimer[] = [];
  private expiredLog: ActiveVoiceTimer[] = [];
  private nextTick: NodeJS.Timeout | null = null;
  private started = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: FastVoiceTimerManagerOptions) {
    this.options = options;
    this.sealed = options.encryptedStore
      ? new SealedDocument(options.file, options.encryptedStore, "voice-timers.enc")
      : null;
  }

  private nowMs(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Loads persisted timers from disk and starts scheduling active ones. */
  async start(): Promise<void> {
    if (this.started) return;
    try {
      const raw = this.sealed
        ? await this.sealed.read()
        : await readFile(this.options.file, "utf8");
      if (raw !== null) {
        let parsed: ReturnType<typeof TimerFileSchema.safeParse> | null;
        try {
          parsed = TimerFileSchema.safeParse(JSON.parse(raw));
        } catch {
          parsed = null;
        }
        if (!parsed?.success) {
          // It opened but is not a timer list she can read (damaged, or written by a newer
          // version): she starts with none, and the next save keeps his copy beside the new one.
          this.sealed?.keepAsideOnNextWrite();
          console.warn(
            "[fast-voice-timers] the saved timers could not be read; they are kept aside and she starts with none.",
          );
        } else {
          const now = this.nowMs();
          // Keep unexpired timers; fire timers that expired within the last 5 minutes.
          const recentCutoff = now - 5 * 60_000;
          const active: ActiveVoiceTimer[] = [];
          const missed: ActiveVoiceTimer[] = [];
          for (const t of parsed.data.timers) {
            const exp = Date.parse(t.expiresAt);
            if (!Number.isFinite(exp)) continue;
            if (exp > now) active.push({ ...t });
            else if (exp >= recentCutoff) missed.push({ ...t });
          }
          this.timers = active.slice(0, MAX_ACTIVE_TIMERS);
          for (const m of missed) {
            this.notifyExpired(m);
          }
          if (missed.length > 0 || active.length !== parsed.data.timers.length) {
            void this.persist();
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[fast-voice-timers] could not read saved timers:", error);
      }
    }
    this.started = true;
    this.schedule();
  }

  /** Stops the background scheduler timer cleanly (does not delete persisted timers). */
  stop(): void {
    this.started = false;
    if (this.nextTick) {
      clearTimeout(this.nextTick);
      this.nextTick = null;
    }
  }

  /** Waits for any in-flight durable disk save to settle. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  /** Returns active unexpired timers sorted soonest-first. */
  listActive(): ActiveVoiceTimer[] {
    const now = this.nowMs();
    return this.timers
      .filter((t) => Date.parse(t.expiresAt) > now)
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
      .map((t) => ({ ...t }));
  }

  /** Returns timers that have expired during this session (newest last). */
  listExpired(): ActiveVoiceTimer[] {
    return this.expiredLog.map((t) => ({ ...t }));
  }

  /**
   * Creates and schedules a timer in memory immediately (< 0.1 ms) and kicks off
   * durable disk persistence via `writeFileDurably`.
   */
  setTimer(durationMs: number, rawLabel?: string): ActiveVoiceTimer {
    // Overdue timers the scheduler has not reached yet still fill slots: fire them (they are due)
    // before counting, so the cap below never pushes out a timer that is still running.
    if (this.timers.length >= MAX_ACTIVE_TIMERS) this.tick();
    const clampedMs = Math.max(
      MIN_TIMER_DURATION_MS,
      Math.min(MAX_TIMER_DURATION_MS, Math.round(durationMs)),
    );
    const label = (rawLabel ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "timer";
    const now = this.nowMs();
    const timer: ActiveVoiceTimer = {
      id: `tmr-${randomBytes(4).toString("hex")}`,
      label,
      durationMs: clampedMs,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + clampedMs).toISOString(),
    };
    this.timers.push(timer);
    // Last resort for direct callers only: voice requests are refused before reaching the cap
    // (`planTimerCommand`), so they never evict a running timer.
    if (this.timers.length > MAX_ACTIVE_TIMERS) {
      this.timers.shift();
    }
    this.started = true;
    this.schedule();
    void this.persist();
    return { ...timer };
  }

  /** Cancels matching active timers (by label, all, or soonest active timer) and persists durably. */
  cancelTimer(labelQuery?: string | null, all = false): ActiveVoiceTimer[] {
    const active = this.listActive();
    if (active.length === 0) return [];
    let toRemove: ActiveVoiceTimer[];
    if (all) {
      toRemove = active;
    } else if (labelQuery && labelQuery.trim()) {
      toRemove = timersNamed(active, labelQuery);
    } else {
      const first = active[0];
      toRemove = first ? [first] : [];
    }
    if (toRemove.length === 0) return [];
    const dropIds = new Set(toRemove.map((t) => t.id));
    this.timers = this.timers.filter((t) => !dropIds.has(t.id));
    this.schedule();
    void this.persist();
    return toRemove;
  }

  /** Cancels exactly the active timers with these ids and persists durably. */
  cancelTimersById(ids: readonly string[]): ActiveVoiceTimer[] {
    const wanted = new Set(ids);
    const toRemove = this.listActive().filter((t) => wanted.has(t.id));
    if (toRemove.length === 0) return [];
    const dropIds = new Set(toRemove.map((t) => t.id));
    this.timers = this.timers.filter((t) => !dropIds.has(t.id));
    this.schedule();
    void this.persist();
    return toRemove;
  }

  /** Time left on an active timer by this manager's clock (0 once it is due). */
  remainingMsOf(timer: ActiveVoiceTimer): number {
    return Math.max(0, Date.parse(timer.expiresAt) - this.nowMs());
  }

  /**
   * Adds time to one active timer, keeping its id and label, and persists durably. Returns null,
   * changing nothing, when the timer is gone or the time left would fall outside the limits.
   */
  extendTimer(id: string, addMs: number): ActiveVoiceTimer | null {
    const now = this.nowMs();
    const index = this.timers.findIndex((t) => t.id === id && Date.parse(t.expiresAt) > now);
    const current = this.timers[index];
    if (!current) return null;
    const add = Math.round(addMs);
    const expiresAtMs = Date.parse(current.expiresAt) + add;
    if (add < MIN_TIMER_DURATION_MS || expiresAtMs - now > MAX_TIMER_DURATION_MS) return null;
    const updated: ActiveVoiceTimer = {
      ...current,
      durationMs: current.durationMs + add,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    this.timers[index] = updated;
    this.schedule();
    void this.persist();
    return { ...updated };
  }

  /**
   * Restarts one active timer at a new duration from now, keeping its id and label, and persists
   * durably. Returns null, changing nothing, when the timer is gone or the duration is out of range.
   */
  replaceTimer(id: string, durationMs: number): ActiveVoiceTimer | null {
    const now = this.nowMs();
    const index = this.timers.findIndex((t) => t.id === id && Date.parse(t.expiresAt) > now);
    const current = this.timers[index];
    if (!current) return null;
    const ms = Math.round(durationMs);
    if (ms < MIN_TIMER_DURATION_MS || ms > MAX_TIMER_DURATION_MS) return null;
    const updated: ActiveVoiceTimer = {
      ...current,
      durationMs: ms,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ms).toISOString(),
    };
    this.timers[index] = updated;
    this.schedule();
    void this.persist();
    return { ...updated };
  }

  /** Formats remaining time for matching active timer(s) in crisp spoken English. */
  remainingSummary(labelQuery?: string | null): string {
    const now = this.nowMs();
    let active = this.listActive();
    if (labelQuery && labelQuery.trim()) {
      active = timersNamed(active, labelQuery);
      if (active.length === 0) {
        return `No active timer matching "${labelQuery.trim()}".`;
      }
    }
    if (active.length === 0) return "No timers are running.";
    if (active.length === 1) {
      const first = active[0];
      if (!first) return "No timers are running.";
      const leftMs = Math.max(0, Date.parse(first.expiresAt) - now);
      const name = first.label === "timer" ? "the timer" : `the ${first.label} timer`;
      return `${formatDurationWords(leftMs)} left on ${name}.`;
    }
    const items = active.slice(0, 4).map((t) => {
      const leftMs = Math.max(0, Date.parse(t.expiresAt) - now);
      return `${t.label}: ${formatDurationWords(leftMs)}`;
    });
    return `${active.length} timers running — ${items.join("; ")}.`;
  }

  /** Manually triggers a clock check (useful in deterministic clock tests). */
  tick(): ActiveVoiceTimer[] {
    const now = this.nowMs();
    const due = this.timers.filter((t) => Date.parse(t.expiresAt) <= now);
    if (due.length === 0) {
      this.schedule();
      return [];
    }
    const dueIds = new Set(due.map((t) => t.id));
    this.timers = this.timers.filter((t) => !dueIds.has(t.id));
    for (const timer of due) {
      this.notifyExpired(timer);
    }
    this.schedule();
    void this.persist();
    return due.map((t) => ({ ...t }));
  }

  private notifyExpired(timer: ActiveVoiceTimer): void {
    this.expiredLog.push({ ...timer });
    if (this.expiredLog.length > 40) this.expiredLog.shift();
    try {
      this.options.onExpired?.({ ...timer }, getFastVoiceEarcon("timer_expired"));
    } catch (error) {
      console.warn("[fast-voice-timers] onExpired listener failed:", error);
    }
  }

  private schedule(): void {
    if (this.nextTick) {
      clearTimeout(this.nextTick);
      this.nextTick = null;
    }
    if (!this.started || this.timers.length === 0) return;
    const soonest = this.timers.reduce<number>(
      (min, t) => Math.min(min, Date.parse(t.expiresAt)),
      Infinity,
    );
    if (!Number.isFinite(soonest)) return;
    const waitMs = Math.max(0, Math.min(soonest - this.nowMs(), TIMER_POLL_CAP_MS));
    this.nextTick = setTimeout(() => {
      this.tick();
    }, waitMs);
    this.nextTick.unref();
  }

  readonly words: WordsKept = listOfWords<ActiveVoiceTimer>({
    ready: () =>
      readIfBusyBefore(this.sealed, async () => {
        // Those set meanwhile are not in the file yet, and go on running.
        const set = this.timers;
        this.started = false;
        await this.start();
        this.timers = [...this.timers.filter((t) => !set.some(({ id }) => id === t.id)), ...set];
        this.schedule();
      }),
    all: () => [...this.timers, ...this.expiredLog],
    words: (timer) => [timer.label],
    at: (timer) => timer.createdAt,
    remove: (gone) => {
      this.timers = this.timers.filter((timer) => !gone.has(timer));
      this.expiredLog = this.expiredLog.filter((timer) => !gone.has(timer));
      this.schedule();
    },
    save: () => this.save(),
    document: () => this.sealed,
  });

  private persist(): Promise<void> {
    return this.save().catch((error: unknown) => {
      console.warn("[fast-voice-timers] could not save timers:", error);
    });
  }

  private save(): Promise<void> {
    const payload = `${JSON.stringify({ version: 1, timers: this.timers }, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (this.sealed) {
          await this.sealed.write(payload);
          return;
        }
        await mkdir(dirname(this.options.file), { recursive: true, mode: 0o700 });
        await writeFileDurably(this.options.file, payload);
      });
    return this.writeChain;
  }
}

// ---------- Duration formatting ----------

export function formatDurationWords(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (seconds > 0 && hours === 0) {
    parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  }
  return parts.join(" ") || "0 seconds";
}

/** "a", "a and b", "a, b and c". */
export function joinSpoken(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;
}
