import type { LanguageCode } from "../../languages.ts";
import type { VoiceBackend } from "../backend.ts";
import { latinToSay } from "../speechText.ts";

/** A pause longer than this after the last sound of a reply, and what comes next is another one. */
const REPLY_PAUSE_MS = 1_500;
/** A voice that could not be loaded is not tried again with every sentence. */
const RETRY_AFTER_MS = 60_000;

export interface LightMeanwhileOptions {
  /** The voice he chose, which takes a while to load. */
  readonly chosen: VoiceBackend;
  readonly light: VoiceBackend;
  readonly now: () => number;
  /** Told when loading begins, ends, or fails. */
  readonly onLoading: (state: "loading" | "loaded" | Error) => void;
}

/**
 * Lets the light voice speak while the chosen one is loading, which takes about twenty seconds of
 * silence otherwise. A reply that began in the light voice also ends in it: her voice never changes
 * in the middle of what she says.
 */
export class LightMeanwhile {
  private readonly options: LightMeanwhileOptions;
  private loading: Promise<void> | null = null;
  private retryAt = 0;
  /** When the last sound the light voice made in place of the other has been heard; 0: none. */
  private heardUntil = 0;
  /** Counts how often the chosen voice was put away: loading cut short by that is no failure. */
  private putAway = 0;

  constructor(options: LightMeanwhileOptions) {
    this.options = options;
  }

  /** Whether the light voice can speak in place of the other: here, and in this language. */
  canStandIn(language?: LanguageCode): boolean {
    const { chosen, light } = this.options;
    return (
      chosen.isLoaded !== undefined &&
      (light.modelsMissing?.().length ?? 0) === 0 &&
      (language === undefined || light.supports(language))
    );
  }

  /** Begins to load the chosen voice, unless it is loaded, on its way, or has just failed. */
  load(): void {
    const { chosen, now, onLoading } = this.options;
    if (this.loading || chosen.isLoaded?.() !== false || now() < this.retryAt) return;
    const run = this.putAway;
    onLoading("loading");
    this.loading = chosen.warm().then(
      () => {
        this.loading = null;
        if (run === this.putAway) onLoading("loaded");
      },
      (error: unknown) => {
        this.loading = null;
        if (run !== this.putAway) return;
        this.retryAt = now() + RETRY_AFTER_MS;
        onLoading(error instanceof Error ? error : new Error(String(error)));
      },
    );
  }

  /** Whether the light voice is to speak `text`, which comes next. */
  speaks(language: LanguageCode, text: string): boolean {
    if (!this.canStandIn(language)) return false;
    const { chosen, light, now } = this.options;
    // A sentence in letters that the light voice cannot read waits for the other, which then goes on.
    if (light.readsOnlyLatin?.(language) === true && !/[\p{L}\p{N}]/u.test(latinToSay(text))) {
      this.heardUntil = 0;
      return false;
    }
    if (chosen.isLoaded?.() !== true) {
      this.load();
      return true;
    }
    if (this.heardUntil === 0) return false;
    if (now() < this.heardUntil + REPLY_PAUSE_MS) return true;
    this.heardUntil = 0;
    return false;
  }

  noteSpoken(samples: number, sampleRate: number): void {
    const from = Math.max(this.options.now(), this.heardUntil);
    this.heardUntil = from + (samples / Math.max(1, sampleRate)) * 1000;
  }

  /** The chosen voice is being put away on purpose. */
  notePutAway(): void {
    this.putAway += 1;
    this.retryAt = 0;
  }
}
