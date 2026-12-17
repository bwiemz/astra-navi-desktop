import type { VoiceState } from "../../shared/ipc.ts";

/** She keeps looking at him this long after her name is heard (the stage's tail comes after). */
const ADDRESSED_LOOK_MS = 2500;
/** Typing counts while the chat box's text changed this recently. */
const TYPING_LOOK_MS = 1000;

type Source = "voice" | "typing";
type Timer = ReturnType<typeof setTimeout>;

/**
 * When he is speaking or typing to her, for her gaze (`Stage.setUserAttention`). Voice counts
 * while he is heard and the speech is for her, and for 2.5 s after her name is heard; typing
 * counts while her chat box's text changed in the last second. Only booleans pass through here,
 * never what he said or typed, and a timer exists only while one of them is on.
 */
export class UserAttention {
  private readonly report: (source: Source, active: boolean) => void;
  private readonly on: Record<Source, boolean> = { voice: false, typing: false };
  private hearingForHer = false;
  private addressedTimer: Timer | null = null;
  private typingTimer: Timer | null = null;

  constructor(report: (source: Source, active: boolean) => void) {
    this.report = report;
  }

  /** A voice state, and whether speech heard now is for her. */
  voiceState(state: VoiceState, forHer: boolean): void {
    this.hearingForHer = forHer && (state === "hearing" || state === "transcribing");
    this.sync("voice", this.hearingForHer || this.addressedTimer !== null);
  }

  /** What was just heard began with her name. */
  addressed(): void {
    if (this.addressedTimer !== null) clearTimeout(this.addressedTimer);
    this.addressedTimer = setTimeout(() => {
      this.addressedTimer = null;
      this.sync("voice", this.hearingForHer);
    }, ADDRESSED_LOOK_MS);
    this.sync("voice", true);
  }

  /** The text in her chat box changed while it had focus. */
  typed(): void {
    if (this.typingTimer !== null) clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => this.typingEnded(), TYPING_LOOK_MS);
    this.sync("typing", true);
  }

  /** Her chat box lost focus, or a second passed with no change. */
  typingEnded(): void {
    if (this.typingTimer !== null) clearTimeout(this.typingTimer);
    this.typingTimer = null;
    this.sync("typing", false);
  }

  private sync(source: Source, active: boolean): void {
    if (this.on[source] === active) return;
    this.on[source] = active;
    this.report(source, active);
  }
}
