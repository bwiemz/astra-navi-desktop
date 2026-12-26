import type { WyomingAudioFormat, WyomingEvent } from "../../../plugins/home-assistant-mqtt/wyoming.ts";

const PIECE_BYTES = 16_384;
/**
 * How long the end of a clause waits for the next one to fill a whole piece. Well under the sound
 * a whole piece holds, so a satellite that plays as it hears does not run dry meanwhile.
 */
const TAIL_WAIT_MS = 100;

/**
 * Sends one answer's speech to a satellite while the rest of it is still being made:
 * `audio-start`, pieces of 16 KiB, `audio-stop`. Handing sound over never waits for the satellite.
 */
export class SpeechFrames {
  private readonly write: (event: WyomingEvent) => Promise<boolean>;
  private readonly connected: () => boolean;
  private waiting: Buffer = Buffer.alloc(0);
  private ended = false;
  private lost = false;
  private wake: (() => void) | null = null;
  private sending: Promise<void> | null = null;

  constructor(write: (event: WyomingEvent) => Promise<boolean>, connected: () => boolean) {
    this.write = write;
    this.connected = connected;
  }

  /** Whether any sound was handed over. */
  get begun(): boolean {
    return this.sending !== null;
  }

  /** Hands sound over; false once the satellite is gone, or the answer is over. */
  push(pcm: Buffer, format: WyomingAudioFormat): boolean {
    if (this.lost || this.ended || !this.connected()) return false;
    this.waiting = this.waiting.length > 0 ? Buffer.concat([this.waiting, pcm]) : pcm;
    this.sending ??= this.send({
      rate: format.rate,
      width: format.width,
      channels: format.channels,
    });
    this.wake?.();
    return true;
  }

  /** Sends what is left and ends the answer. */
  async end(): Promise<void> {
    this.ended = true;
    this.wake?.();
    await this.sending;
    if (!this.lost) await this.write({ type: "audio-stop" });
  }

  /** Ends without the rest: the speech could not be finished. */
  async breakOff(): Promise<void> {
    this.waiting = Buffer.alloc(0);
    this.ended = true;
    this.wake?.();
    await this.sending;
  }

  private async send(data: Record<string, unknown>): Promise<void> {
    this.lost = !(await this.write({ type: "audio-start", data }));
    while (!this.lost) {
      const full = this.waiting.length >= PIECE_BYTES;
      if (!full && !this.ended && (await this.more(this.waiting.length > 0))) continue;
      const payload = this.waiting.subarray(0, PIECE_BYTES);
      this.waiting = this.waiting.subarray(payload.length);
      if (payload.length > 0) {
        this.lost = !(await this.write({ type: "audio-chunk", data, payload }));
      } else if (this.ended) {
        return;
      }
    }
    this.waiting = Buffer.alloc(0);
  }

  /** Waits for more sound or the end; false when a tail has waited long enough. */
  private more(tail: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = tail ? setTimeout(() => done(false), TAIL_WAIT_MS) : null;
      const done = (came: boolean): void => {
        if (timer) clearTimeout(timer);
        this.wake = null;
        resolve(came);
      };
      this.wake = () => done(true);
    });
  }
}
