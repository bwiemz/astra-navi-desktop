// Runs on the audio thread: circular ring-buffer playback processor with a 10 ms jitter
// buffer, 5 ms clickless overlap-add crossfades, 25 ms filler crossfade abort, zero-GC RMS
// metering, and sample-accurate playback ACKs. Plain JavaScript because worklets load separately.
class VoicePlaybackRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000;
    this.sr = sr;
    // Fixed 6-second pre-allocated circular ring buffer (zero allocations inside process()).
    this.capacity = Math.max(48000 * 6, Math.round(sr * 6));
    this.ring = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.available = 0;

    // 10 ms jitter buffer + 5 ms clickless overlap-add crossfade defaults.
    this.jitterSamples = Math.max(128, Math.round(sr * 0.01));
    this.defaultCrossfadeSamples = Math.max(16, Math.round(sr * 0.005));
    this.fadeInSamples = Math.max(16, Math.round(sr * 0.002));
    this.rmsIntervalSamples = Math.max(256, Math.round(sr * 0.033));

    // Pending overflow chunks when incoming audio exceeds remaining ring headroom.
    this.pendingChunks = [];
    this.chunkMarkers = [];

    this.playing = false;
    this.buffering = false;
    this.jitterWaitSamples = 0;
    this.samplesPlayed = 0;
    this.totalScheduledSamples = 0;
    this.rmsSqSum = 0;
    this.rmsCount = 0;

    // Clickless stop/clear fade-out state.
    this.fadeOutRemaining = 0;
    this.fadeOutTotal = 0;

    this.port.onmessage = (event) => {
      this.handleMessage(event.data);
    };
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "clear") {
      const fadeSamples = Math.max(
        0,
        Math.min(Math.round(this.sr * 0.05), Math.trunc(msg.fadeSamples || 0)),
      );
      this.pendingChunks.length = 0;
      this.chunkMarkers.length = 0;
      if (this.playing && this.available > 0 && fadeSamples > 0) {
        const keep = Math.min(this.available, fadeSamples);
        this.available = keep;
        this.writeIdx = (this.readIdx + keep) % this.capacity;
        this.fadeOutRemaining = keep;
        this.fadeOutTotal = keep;
      } else {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.available = 0;
        this.fadeOutRemaining = 0;
        this.fadeOutTotal = 0;
        this.playing = false;
        this.buffering = false;
        this.jitterWaitSamples = 0;
      }
      this.totalScheduledSamples = this.samplesPlayed + this.available;
      return;
    }

    if (msg.type !== "enqueue") return;
    const rawSamples = msg.samples;
    const isFloat32 =
      rawSamples instanceof Float32Array ||
      (ArrayBuffer.isView(rawSamples) &&
        rawSamples.BYTES_PER_ELEMENT === 4 &&
        Object.prototype.toString.call(rawSamples) === "[object Float32Array]");
    if (!isFloat32 || rawSamples.length === 0) return;

    const gain =
      typeof msg.gainScale === "number" && Number.isFinite(msg.gainScale)
        ? Math.max(0.15, Math.min(1.25, msg.gainScale))
        : 1.0;
    const gapSamples = Math.max(0, Math.trunc(msg.gapSamples || 0));
    const crossfadeSamples = Math.max(
      0,
      Math.min(
        this.defaultCrossfadeSamples * 6,
        Math.trunc(
          msg.crossfadeSamples !== undefined ? msg.crossfadeSamples : this.defaultCrossfadeSamples,
        ),
      ),
    );
    const abortFadeSamples = Math.max(0, Math.trunc(msg.abortActiveFadeSamples || 0));

    // 25 ms clickless overlap-add crossfade abort: blends incoming TTS frame 0 directly over
    // the active filler tail and drops all remaining filler samples.
    if (abortFadeSamples > 0 && (this.available > 0 || this.pendingChunks.length > 0)) {
      this.pendingChunks.length = 0;
      this.chunkMarkers.length = 0;
      this.fadeOutRemaining = 0;
      this.fadeOutTotal = 0;
      const keep = Math.min(this.available, abortFadeSamples, rawSamples.length);
      this.available = keep;
      this.writeIdx = (this.readIdx + keep) % this.capacity;
      this.totalScheduledSamples = this.samplesPlayed + this.available;
      this.enqueueInternal(rawSamples, gain, 0, keep, msg);
      return;
    }

    this.enqueueInternal(rawSamples, gain, gapSamples, crossfadeSamples, msg);
  }

  enqueueInternal(samples, gain, gapSamples, crossfadeSamples, msg) {
    // Cancel any in-progress clear fade-out if fresh audio arrives.
    if (this.fadeOutRemaining > 0) {
      this.fadeOutRemaining = 0;
      this.fadeOutTotal = 0;
    }

    const wasEmpty = this.available === 0 && this.pendingChunks.length === 0;
    const effectiveGap = wasEmpty ? 0 : gapSamples;
    const effectiveOverlap =
      !wasEmpty && effectiveGap === 0 && crossfadeSamples > 0
        ? Math.min(crossfadeSamples, this.available, samples.length)
        : 0;

    const startSampleIndex = Math.max(
      this.samplesPlayed,
      this.totalScheduledSamples + effectiveGap - effectiveOverlap,
    );
    const endSampleIndex = startSampleIndex + samples.length;
    this.totalScheduledSamples = endSampleIndex;

    if (msg.chunkId !== undefined || msg.text) {
      this.chunkMarkers.push({
        chunkId: msg.chunkId,
        text: msg.text || "",
        startSampleIndex,
        endSampleIndex,
        durationSec: samples.length / this.sr,
        started: false,
      });
    }

    this.pendingChunks.push({
      samples,
      offset: 0,
      gain,
      gapRemaining: effectiveGap,
      overlapRemaining: effectiveOverlap,
      overlapTotal: effectiveOverlap,
      fadeInDone: !wasEmpty,
    });

    this.pumpPendingIntoRing();
    if (!this.playing) {
      this.buffering = true;
      // Short immediate clips (or when jitter threshold is already satisfied) start right away.
      if (this.available >= this.jitterSamples || msg.immediate === true) {
        this.playing = true;
        this.buffering = false;
        this.jitterWaitSamples = 0;
      }
    }
  }

  pumpPendingIntoRing() {
    while (this.pendingChunks.length > 0) {
      const head = this.pendingChunks[0];

      // 1. Write any inter-sentence silence gap samples first.
      if (head.gapRemaining > 0) {
        const free = this.capacity - this.available;
        if (free <= 0) return;
        const zeros = Math.min(free, head.gapRemaining);
        for (let i = 0; i < zeros; i += 1) {
          this.ring[this.writeIdx] = 0;
          this.writeIdx = (this.writeIdx + 1) % this.capacity;
        }
        this.available += zeros;
        head.gapRemaining -= zeros;
        if (head.gapRemaining > 0) return;
      }

      // 2. Overlap-add 5 ms (or 25 ms abort) raised-cosine crossfade with the ring's tail.
      if (head.overlapRemaining > 0 && head.offset === 0) {
        const overlap = Math.min(head.overlapRemaining, this.available, head.samples.length);
        const startRingPos = (this.writeIdx - overlap + this.capacity) % this.capacity;
        for (let i = 0; i < overlap; i += 1) {
          const t = overlap > 1 ? i / (overlap - 1) : 1;
          const fadeIn = 0.5 * (1 - Math.cos(Math.PI * t));
          const fadeOut = 1 - fadeIn;
          const ringPos = (startRingPos + i) % this.capacity;
          this.ring[ringPos] =
            this.ring[ringPos] * fadeOut + head.samples[i] * head.gain * fadeIn;
        }
        head.offset = overlap;
        head.overlapRemaining = 0;
        head.fadeInDone = true;
      }

      // 3. Copy remaining samples into circular ring buffer.
      const remaining = head.samples.length - head.offset;
      if (remaining <= 0) {
        this.pendingChunks.shift();
        continue;
      }
      const free = this.capacity - this.available;
      if (free <= 0) return;

      const count = Math.min(free, remaining);
      const fadeInLen = head.fadeInDone ? 0 : Math.min(this.fadeInSamples, head.samples.length);
      for (let i = 0; i < count; i += 1) {
        const srcIdx = head.offset + i;
        let sample = head.samples[srcIdx] * head.gain;
        if (fadeInLen > 0 && srcIdx < fadeInLen) {
          const env = 0.5 * (1 - Math.cos((Math.PI * (srcIdx + 1)) / fadeInLen));
          sample *= env;
        }
        this.ring[this.writeIdx] = sample;
        this.writeIdx = (this.writeIdx + 1) % this.capacity;
      }
      head.offset += count;
      this.available += count;
      if (head.offset >= fadeInLen) head.fadeInDone = true;
      if (head.offset >= head.samples.length) {
        this.pendingChunks.shift();
      } else {
        return;
      }
    }
  }

  emitChunkMarkers(blockEndSample) {
    let i = 0;
    while (i < this.chunkMarkers.length) {
      const marker = this.chunkMarkers[i];
      if (!marker.started && blockEndSample > marker.startSampleIndex) {
        marker.started = true;
        const audioTimeSec =
          typeof currentTime === "number" && Number.isFinite(currentTime) ? currentTime : 0;
        this.port.postMessage({
          type: "chunk-started",
          chunkId: marker.chunkId,
          text: marker.text,
          audioTimeSec,
          durationSec: marker.durationSec,
        });
      }
      if (blockEndSample >= marker.endSampleIndex) {
        this.port.postMessage({
          type: "chunk-ended",
          chunkId: marker.chunkId,
        });
        this.chunkMarkers.splice(i, 1);
      } else {
        i += 1;
      }
    }
  }

  process(_inputs, outputs) {
    const outputChannel = outputs[0] && outputs[0][0];
    if (!outputChannel) return true;
    const blockLen = outputChannel.length;

    if (this.pendingChunks.length > 0) {
      this.pumpPendingIntoRing();
    }

    if (this.buffering && !this.playing) {
      this.jitterWaitSamples += blockLen;
      if (
        this.available >= this.jitterSamples ||
        (this.available > 0 && this.jitterWaitSamples > this.jitterSamples)
      ) {
        this.playing = true;
        this.buffering = false;
        this.jitterWaitSamples = 0;
      } else {
        outputChannel.fill(0);
        return true;
      }
    }

    if (!this.playing || this.available === 0) {
      outputChannel.fill(0);
      return true;
    }

    const toRead = Math.min(blockLen, this.available);
    let sqSum = 0;
    for (let i = 0; i < toRead; i += 1) {
      let s = this.ring[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacity;
      if (this.fadeOutRemaining > 0) {
        const gain = this.fadeOutTotal > 0 ? this.fadeOutRemaining / this.fadeOutTotal : 0;
        s *= gain;
        this.fadeOutRemaining -= 1;
      }
      outputChannel[i] = s;
      sqSum += s * s;
    }
    for (let i = toRead; i < blockLen; i += 1) {
      outputChannel[i] = 0;
    }

    this.available -= toRead;
    this.samplesPlayed += toRead;

    if (this.pendingChunks.length > 0) {
      this.pumpPendingIntoRing();
    }

    this.emitChunkMarkers(this.samplesPlayed);

    this.rmsSqSum += sqSum;
    this.rmsCount += toRead;
    if (this.rmsCount >= this.rmsIntervalSamples) {
      const rms = Math.sqrt(this.rmsSqSum / this.rmsCount);
      this.rmsSqSum = 0;
      this.rmsCount = 0;
      this.port.postMessage({ type: "rms", rms });
    }

    if (this.available === 0 && this.pendingChunks.length === 0) {
      this.playing = false;
      this.buffering = false;
      this.jitterWaitSamples = 0;
      this.fadeOutRemaining = 0;
      this.fadeOutTotal = 0;
      if (this.rmsCount > 0) {
        const rms = Math.sqrt(this.rmsSqSum / this.rmsCount);
        this.rmsSqSum = 0;
        this.rmsCount = 0;
        this.port.postMessage({ type: "rms", rms });
      }
      this.port.postMessage({ type: "drained" });
    }

    return true;
  }
}

registerProcessor("voice-playback-ring", VoicePlaybackRingProcessor);
