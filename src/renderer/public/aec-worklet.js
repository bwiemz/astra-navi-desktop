// Runs on the WebAudio audio-rendering thread: zero-GC full-duplex Acoustic Echo Cancellation
// (AEC) worklet with pre-allocated circular ring buffers and graceful transparent bypass when
// AEC is disabled or no speaker reference channel is attached.
// Plain JavaScript because AudioWorklet modules are loaded directly by URL.
class AecDuplexProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000;
    this.sr = sr;

    // Pre-allocated 0-GC circular ring buffers (1 second capacity at current sample rate).
    this.ringCapacity = Math.max(16384, Math.round(sr));
    this.micRing = new Float32Array(this.ringCapacity);
    this.refRing = new Float32Array(this.ringCapacity);
    this.outRing = new Float32Array(this.ringCapacity);
    this.micWriteIdx = 0;
    this.refWriteIdx = 0;
    this.refReadIdx = 0;
    this.refAvailable = 0;
    this.outWriteIdx = 0;

    // Pre-allocated NLMS adaptive FIR echo-cancellation state (zero heap allocations in process()).
    this.maxFilterLength = 256;
    this.filterLength = 128;
    this.weights = new Float32Array(this.maxFilterLength);
    this.refHistory = new Float32Array(this.maxFilterLength);
    this.refHistPos = 0;
    this.stepSize = 0.35;
    this.eps = 1e-5;

    // Graceful fallback: bypass passes mic input straight through when disabled.
    this.enabled = true;
    this.bypass = false;

    // Zero-GC metering counters (scalar only; telemetry posted every ~100 ms).
    this.meterIntervalSamples = Math.max(512, Math.round(sr * 0.1));
    this.meterCount = 0;
    this.meterMicSq = 0;
    this.meterResSq = 0;
    this.meterRefSq = 0;
    this.framesProcessed = 0;

    this.port.onmessage = (event) => {
      this.handleMessage(event.data);
    };
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "config") {
      if (typeof msg.enabled === "boolean") this.enabled = msg.enabled;
      if (typeof msg.bypass === "boolean") this.bypass = msg.bypass;
      if (typeof msg.stepSize === "number" && Number.isFinite(msg.stepSize)) {
        this.stepSize = Math.max(0.02, Math.min(1.0, msg.stepSize));
      }
      if (typeof msg.filterLength === "number" && Number.isFinite(msg.filterLength)) {
        this.filterLength = Math.max(16, Math.min(this.maxFilterLength, Math.trunc(msg.filterLength)));
      }
      return;
    }

    if (msg.type === "reset") {
      this.weights.fill(0);
      this.refHistory.fill(0);
      this.refHistPos = 0;
      this.micRing.fill(0);
      this.refRing.fill(0);
      this.outRing.fill(0);
      this.micWriteIdx = 0;
      this.refWriteIdx = 0;
      this.refReadIdx = 0;
      this.refAvailable = 0;
      this.outWriteIdx = 0;
      this.meterCount = 0;
      this.meterMicSq = 0;
      this.meterResSq = 0;
      this.meterRefSq = 0;
      return;
    }

    if (msg.type === "reference") {
      const samples = msg.samples;
      const isFloat32 =
        samples instanceof Float32Array ||
        (ArrayBuffer.isView(samples) &&
          samples.BYTES_PER_ELEMENT === 4 &&
          Object.prototype.toString.call(samples) === "[object Float32Array]");
      if (!isFloat32 || samples.length === 0) return;

      const cap = this.ringCapacity;
      for (let i = 0; i < samples.length; i += 1) {
        this.refRing[this.refWriteIdx] = samples[i];
        this.refWriteIdx += 1;
        if (this.refWriteIdx >= cap) this.refWriteIdx = 0;
        if (this.refAvailable < cap) {
          this.refAvailable += 1;
        } else {
          this.refReadIdx += 1;
          if (this.refReadIdx >= cap) this.refReadIdx = 0;
        }
      }
    }
  }

  process(inputs, outputs) {
    const micChannel = inputs[0] && inputs[0][0];
    const refInputChannel = inputs[1] && inputs[1][0];
    const outChannel = outputs[0] && outputs[0][0];

    if (!micChannel || micChannel.length === 0) {
      if (outChannel) outChannel.fill(0);
      return true;
    }

    const len = micChannel.length;
    const cap = this.ringCapacity;
    const aecActive = this.enabled && !this.bypass;

    // Graceful bypass fallback when AEC is disabled: zero distortion, zero allocations.
    if (!aecActive) {
      for (let i = 0; i < len; i += 1) {
        const m = micChannel[i];
        this.micRing[this.micWriteIdx] = m;
        this.micWriteIdx += 1;
        if (this.micWriteIdx >= cap) this.micWriteIdx = 0;

        this.outRing[this.outWriteIdx] = m;
        this.outWriteIdx += 1;
        if (this.outWriteIdx >= cap) this.outWriteIdx = 0;

        if (outChannel) outChannel[i] = m;
        this.meterMicSq += m * m;
        this.meterResSq += m * m;
        this.meterCount += 1;
      }
      this.framesProcessed += 1;
      this.maybePostTelemetry(false);
      return true;
    }

    const L = this.filterLength;
    const weights = this.weights;
    const hist = this.refHistory;
    let histPos = this.refHistPos;

    for (let i = 0; i < len; i += 1) {
      const m = micChannel[i];
      let r = 0;
      if (refInputChannel && i < refInputChannel.length) {
        r = refInputChannel[i];
      } else if (this.refAvailable > 0) {
        r = this.refRing[this.refReadIdx];
        this.refReadIdx += 1;
        if (this.refReadIdx >= cap) this.refReadIdx = 0;
        this.refAvailable -= 1;
      }

      // Record into 0-GC circular mic ring.
      this.micRing[this.micWriteIdx] = m;
      this.micWriteIdx += 1;
      if (this.micWriteIdx >= cap) this.micWriteIdx = 0;

      // Circular reference history write (O(1), zero shifts).
      hist[histPos] = r;

      let predicted = 0;
      let norm = this.eps;
      let idx = histPos;
      for (let k = 0; k < L; k += 1) {
        const h = hist[idx];
        predicted += weights[k] * h;
        norm += h * h;
        idx -= 1;
        if (idx < 0) idx = L - 1;
      }

      const err = m - predicted;
      // Adapt only when far-end reference has non-trivial energy to prevent noise drift.
      if (norm > this.eps * 4) {
        const gain = (this.stepSize * err) / norm;
        let uIdx = histPos;
        for (let k = 0; k < L; k += 1) {
          weights[k] += gain * hist[uIdx];
          uIdx -= 1;
          if (uIdx < 0) uIdx = L - 1;
        }
      }

      histPos += 1;
      if (histPos >= L) histPos = 0;

      const clamped = err > 1 ? 1 : err < -1 ? -1 : err;
      this.outRing[this.outWriteIdx] = clamped;
      this.outWriteIdx += 1;
      if (this.outWriteIdx >= cap) this.outWriteIdx = 0;
      if (outChannel) outChannel[i] = clamped;

      this.meterMicSq += m * m;
      this.meterResSq += clamped * clamped;
      this.meterRefSq += r * r;
      this.meterCount += 1;
    }

    this.refHistPos = histPos;
    this.framesProcessed += 1;
    this.maybePostTelemetry(true);
    return true;
  }

  maybePostTelemetry(aecActive) {
    if (this.meterCount < this.meterIntervalSamples) return;
    const n = this.meterCount;
    const micPower = this.meterMicSq / n;
    const resPower = this.meterResSq / n;
    const refPower = this.meterRefSq / n;
    const erleDb = aecActive
      ? 10 * Math.log10((micPower + 1e-12) / (resPower + 1e-12))
      : 0;

    this.port.postMessage({
      type: "telemetry",
      aecActive,
      micRms: Math.sqrt(micPower),
      residualRms: Math.sqrt(resPower),
      refRms: Math.sqrt(refPower),
      erleDb,
      framesProcessed: this.framesProcessed,
    });

    this.meterCount = 0;
    this.meterMicSq = 0;
    this.meterResSq = 0;
    this.meterRefSq = 0;
  }
}

registerProcessor("aec-duplex-processor", AecDuplexProcessor);
