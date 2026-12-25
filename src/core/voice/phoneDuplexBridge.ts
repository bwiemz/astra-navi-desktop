import type { LanguageCode } from "../languages.ts";
import type { StationDeps } from "../station/types.ts";
import type { ThinkerTalkerDuplexCoordinator } from "./thinkerTalkerDuplex.ts";

/**
 * Phone Full-Duplex Voice Synthesizer Bridge (`src/core/voice/phoneDuplexBridge.ts`).
 *
 * Routes Astra Station `/api/voice/stream` phone replies through `ThinkerTalkerDuplexCoordinator`:
 * - Streams real TTS PCM16 frames chunk-by-chunk as the Talker generates them (zero waiting for
 *   the entire reply audio buffer before sending the first phone audio packet).
 * - Converts `Float32Array` Talker PCM -> resampled 16-bit signed LE PCM `Buffer` matching the
 *   phone stream's negotiated `sampleRate` and `frameMs` (`20 ms` packets).
 * - Wires `opts.signal` (`AbortSignal` from phone barge-in / handsOff / revocation) directly into
 *   `coordinator.resolveTask({ action: "keep_reflex", reason: "phone-voice-barge-in" })` so phone
 *   barge-in cuts audio cleanly in `< 40 ms` without cancelling background tasks.
 */

function resampleAndEncodePcm16(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Buffer {
  if (samples.length === 0) return Buffer.alloc(0);
  const outCount =
    fromRate === toRate
      ? samples.length
      : Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const buf = Buffer.allocUnsafe(outCount * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outCount; i += 1) {
    const sample =
      fromRate === toRate
        ? (samples[i] ?? 0)
        : (() => {
            const pos = i * ratio;
            const i0 = Math.min(samples.length - 1, Math.floor(pos));
            const i1 = Math.min(samples.length - 1, i0 + 1);
            const frac = pos - i0;
            return (samples[i0] ?? 0) + ((samples[i1] ?? 0) - (samples[i0] ?? 0)) * frac;
          })();
    const clamped = Math.max(-1, Math.min(1, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return buf;
}

class AsyncBufferQueue implements AsyncIterable<Buffer> {
  private readonly items: Buffer[] = [];
  private readonly waiters: Array<(res: IteratorResult<Buffer>) => void> = [];
  private closed = false;

  push(buf: Buffer): void {
    if (this.closed || buf.length === 0) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: buf, done: false });
      return;
    }
    this.items.push(buf);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Buffer> {
    return {
      next: (): Promise<IteratorResult<Buffer>> => {
        const nextItem = this.items.shift();
        if (nextItem !== undefined) return Promise.resolve({ value: nextItem, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

export function createPhoneDuplexVoiceSynthesizer(deps: {
  readonly getCoordinator: () => ThinkerTalkerDuplexCoordinator | null;
  readonly getLanguage?: () => LanguageCode;
}): NonNullable<StationDeps["synthesizeVoiceReply"]> {
  let phoneSeq = 0;

  return async (text, opts) => {
    const clean = text.trim();
    if (!clean || opts.signal.aborted) return null;
    const coordinator = deps.getCoordinator();
    if (!coordinator) return null;
    const status = coordinator.getStatus();
    if (!status.enabled || !status.realTtsBackendAvailable) return null;

    const turnId = `phone-duplex-${++phoneSeq}`;
    const queue = new AsyncBufferQueue();
    const targetRate = opts.sampleRate || 16_000;
    const frameBytes = Math.max(320, Math.round((targetRate * Math.max(10, opts.frameMs || 20)) / 1000) * 2);

    const onAbort = (): void => {
      coordinator.resolveTask({ action: "keep_reflex", reason: "phone-voice-barge-in" });
      queue.close();
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });

    let remainder: Buffer = Buffer.alloc(0);
    let heardUntil = 0;
    const execPromise = coordinator
      .streamThinkerToTalker({
        turnId,
        // The blanks stay with the text: a talker that joins the pieces again must not lose them.
        tokenStream: clean.split(/(?<=[.!?。！？])(?=\s)/),
        uncut: { soundAheadMs: () => Math.max(0, heardUntil - performance.now()) },
        language: deps.getLanguage?.() ?? "en",
        suppressDefaultPlaybackCallback: true,
        onPcmChunk: (chunk) => {
          if (opts.signal.aborted) return;
          heardUntil =
            Math.max(performance.now(), heardUntil) +
            (chunk.samples.length / chunk.sampleRate) * 1000;
          const encoded = resampleAndEncodePcm16(chunk.samples, chunk.sampleRate, targetRate);
          if (encoded.length === 0) return;
          const combined = remainder.length > 0 ? Buffer.concat([remainder, encoded]) : encoded;
          let offset = 0;
          while (offset + frameBytes <= combined.length) {
            queue.push(combined.subarray(offset, offset + frameBytes));
            offset += frameBytes;
          }
          remainder = combined.subarray(offset);
        },
      })
      .finally(() => {
        if (!opts.signal.aborted && remainder.length > 0) {
          queue.push(remainder);
          remainder = Buffer.alloc(0);
        }
        opts.signal.removeEventListener("abort", onAbort);
        queue.close();
      });

    // Ensure any unexpected rejection is observed without unhandled promise rejection.
    void execPromise.catch(() => undefined);
    return queue;
  };
}
