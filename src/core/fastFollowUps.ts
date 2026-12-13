// A short-lived memory for the fast voice path: after a fast timer action it remembers the last
// action, or one open "which one?" question, for FOLLOW_UP_WINDOW_MS. Expiry is checked at read
// time against the injected clock; the class starts no timers.
import type { TimerUnit } from "./fastVoiceCommands.ts";

export const FOLLOW_UP_WINDOW_MS = 60_000;

export interface TimerBinding {
  timerId: string;
  label: string;
  action: "set" | "replace" | "extend";
  durationMs: number;
  unit: TimerUnit | null;
  /** extend only: the amount added and the expiry before the extend (epoch ms). */
  addMs?: number;
  expiresBeforeExtendMs?: number;
  at: number;
}

export type TimerAskCommand =
  | { kind: "extend"; addMs: number }
  | { kind: "replace"; durationMs: number }
  | { kind: "cancel" }
  | { kind: "status" };

export interface TimerQuestion {
  kind: "timer";
  command: TimerAskCommand;
  candidateIds: string[]; // spoken order
  spokenCount: number; // at most 4
  at: number;
}

export interface WatchQuestion {
  kind: "watch";
  candidates: { id: string; name: string; type: "build" | "order" }[]; // spoken order
  spokenCount: number;
  at: number;
}

export class FastFollowUps {
  private readonly now: () => number;
  private held: { binding: TimerBinding } | { question: TimerQuestion | WatchQuestion } | null =
    null;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now;
  }

  /** Remember a timer action. Replaces whatever is held, binding or question. */
  bind(binding: Omit<TimerBinding, "at">): void {
    this.held = { binding: { ...binding, at: this.now() } };
  }

  /** Remember one open question. Replaces whatever is held, binding or question. */
  ask(question: Omit<TimerQuestion, "at"> | Omit<WatchQuestion, "at">): void {
    this.held = { question: { ...question, at: this.now() } as TimerQuestion | WatchQuestion };
  }

  binding(): TimerBinding | null {
    this.dropIfExpired();
    return this.held !== null && "binding" in this.held ? this.held.binding : null;
  }

  question(): TimerQuestion | WatchQuestion | null {
    this.dropIfExpired();
    return this.held !== null && "question" in this.held ? this.held.question : null;
  }

  isLive(): boolean {
    this.dropIfExpired();
    return this.held !== null;
  }

  clear(): void {
    this.held = null;
  }

  private dropIfExpired(): void {
    if (this.held === null) return;
    const at = "binding" in this.held ? this.held.binding.at : this.held.question.at;
    if (this.now() - at > FOLLOW_UP_WINDOW_MS) this.held = null;
  }
}
