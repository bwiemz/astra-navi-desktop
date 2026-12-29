import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageCode } from "../languages.ts";
import { windowsSystemProgram } from "../windowsPrograms.ts";
import type {
  ProsodyHints,
  SpokenAudio,
  SpokenAudioStreamChunk,
  VoiceBackend,
  VoiceBackendKind,
} from "./backend.ts";
import { latinToSay } from "./speechText.ts";

const LINUX_ESPEAK_CANDIDATES = [
  "/usr/bin/espeak-ng",
  "/usr/local/bin/espeak-ng",
  "/usr/bin/espeak",
] as const;

const MACOS_SAY_BINARY = "/usr/bin/say" as const;
const DEFAULT_SYNTH_TIMEOUT_MS = 10_000;
const WIN_SAPI_COLD_START_TIMEOUT_MS = 30_000;
const WIN_SAPI_IDLE_STOP_MS = 60_000;
const MAX_WAV_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_WORKER_LINE_BYTES = 24 * 1024 * 1024;
const STREAM_CHUNK_MS = 20;

const PS_SAPI_WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false);",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
  "Add-Type -AssemblyName System.Speech;",
  "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;",
  "try {",
  "  while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "    if ([string]::IsNullOrWhiteSpace($line)) { continue }",
  "    $req = $line | ConvertFrom-Json;",
  "    try {",
  "      $s.Rate = [int]$req.rate;",
  "      $ms = New-Object System.IO.MemoryStream;",
  "      try {",
  "        $s.SetOutputToWaveStream($ms);",
  "        $t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String([string]$req.textB64));",
  "        $s.Speak($t);",
  "        $s.SetOutputToNull();",
  "        $out = @{ id = [string]$req.id; ok = $true; wavB64 = [System.Convert]::ToBase64String($ms.ToArray()) } | ConvertTo-Json -Compress;",
  "      } finally { $ms.Dispose(); }",
  "    } catch {",
  "      $out = @{ id = [string]$req.id; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress;",
  "    }",
  "    [Console]::Out.WriteLine($out);",
  "    [Console]::Out.Flush();",
  "  }",
  "} finally { $s.Dispose(); }",
].join(" ");

export type OsSpeechSpawnFn = (
  file: string,
  args: readonly string[],
) => ChildProcessWithoutNullStreams;

function defaultSpawnWorker(
  file: string,
  args: readonly string[],
): ChildProcessWithoutNullStreams {
  return spawn(file, [...args], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

interface PendingSapiRequest {
  readonly id: string;
  readonly resolve: (wav: Buffer) => void;
  readonly reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class WinSapiWorker {
  private readonly binaryPath: string;
  private readonly spawnImpl: OsSpeechSpawnFn;
  private readonly steadyTimeoutMs: number;
  private readonly coldStartTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private stdoutBuf = "";
  private stderrTail = "";
  private pending: PendingSapiRequest | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(options: {
    binaryPath: string;
    spawnImpl: OsSpeechSpawnFn;
    steadyTimeoutMs: number;
    coldStartTimeoutMs?: number;
  }) {
    this.binaryPath = options.binaryPath;
    this.spawnImpl = options.spawnImpl;
    this.steadyTimeoutMs = options.steadyTimeoutMs;
    this.coldStartTimeoutMs = Math.max(
      options.steadyTimeoutMs,
      options.coldStartTimeoutMs ?? WIN_SAPI_COLD_START_TIMEOUT_MS,
    );
  }

  synthesize(textB64: string, sapiRate: number): Promise<Buffer> {
    if (this.disposed) {
      return Promise.reject(new Error("OsSpeechVoice has been disposed."));
    }
    const run = this.queue.then(
      () => this.sendOne(textB64, sapiRate),
      () => this.sendOne(textB64, sapiRate),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  stop(): void {
    this.clearIdleTimer();
    const proc = this.child;
    this.child = null;
    this.ready = false;
    this.stdoutBuf = "";
    this.stderrTail = "";
    if (this.pending) {
      const req = this.pending;
      this.pending = null;
      clearTimeout(req.timer);
      req.reject(new Error("Windows SAPI worker stopped."));
    }
    if (proc) {
      try {
        proc.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      try {
        proc.kill();
      } catch {
        // Ignore already-exited worker.
      }
      proc.unref?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.disposed || !this.child) return;
    this.idleTimer = setTimeout(() => {
      if (!this.pending) this.stop();
    }, WIN_SAPI_IDLE_STOP_MS);
    this.idleTimer.unref?.();
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const proc = this.spawnImpl(this.binaryPath, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      PS_SAPI_WORKER_SCRIPT,
    ]);
    this.child = proc;
    this.ready = false;
    this.stdoutBuf = "";
    this.stderrTail = "";
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (this.child !== proc) return;
      this.handleStdout(chunk);
    });
    proc.stderr.on("data", (chunk: string) => {
      if (this.child !== proc) return;
      this.stderrTail = (this.stderrTail + chunk).slice(-512);
    });
    proc.stdin.on("error", () => {
      // Handled by exit/close path.
    });
    proc.on("error", (err: Error) => {
      if (this.child !== proc) return;
      this.failAndReset(new Error(`Windows SAPI worker failed to start: ${err.message}`));
    });
    proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== proc) return;
      const tail = this.stderrTail.trim();
      const why = tail ? `: ${tail}` : ` (code=${code ?? "null"}, signal=${signal ?? "none"})`;
      this.failAndReset(new Error(`Windows SAPI worker exited${why}`));
    });
    return proc;
  }

  private failAndReset(err: Error): void {
    this.clearIdleTimer();
    const proc = this.child;
    this.child = null;
    this.ready = false;
    this.stdoutBuf = "";
    this.stderrTail = "";
    const req = this.pending;
    this.pending = null;
    if (req) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    if (proc) {
      try {
        proc.kill();
      } catch {
        // Ignore already-exited worker.
      }
      proc.unref?.();
    }
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    if (this.stdoutBuf.length > MAX_WORKER_LINE_BYTES) {
      this.failAndReset(new Error("Windows SAPI worker output exceeded buffer limit."));
      return;
    }
    while (true) {
      const nl = this.stdoutBuf.indexOf("\n");
      if (nl < 0) break;
      const rawLine = this.stdoutBuf.slice(0, nl).replace(/^\uFEFF/, "").replace(/\r$/, "").trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!rawLine || !this.pending) continue;
      let parsed: { id?: unknown; ok?: unknown; wavB64?: unknown; error?: unknown };
      try {
        parsed = JSON.parse(rawLine) as typeof parsed;
      } catch (err) {
        this.failAndReset(
          new Error(`Windows SAPI worker returned invalid JSON: ${(err as Error).message}`),
        );
        return;
      }
      if (parsed.id !== this.pending.id) continue;
      const req = this.pending;
      this.pending = null;
      clearTimeout(req.timer);
      this.ready = true;
      this.armIdleTimer();
      if (parsed.ok === true && typeof parsed.wavB64 === "string") {
        req.resolve(Buffer.from(parsed.wavB64, "base64"));
      } else {
        const msg =
          typeof parsed.error === "string" && parsed.error.trim()
            ? parsed.error.trim()
            : "Windows SAPI synthesis failed.";
        req.reject(new Error(msg));
      }
    }
  }

  private sendOne(textB64: string, sapiRate: number): Promise<Buffer> {
    if (this.disposed) {
      return Promise.reject(new Error("OsSpeechVoice has been disposed."));
    }
    this.clearIdleTimer();
    const proc = this.ensureStarted();
    const id = randomUUID();
    const timeoutMs = this.ready ? this.steadyTimeoutMs : this.coldStartTimeoutMs;
    return new Promise<Buffer>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.pending?.id === id) {
          this.failAndReset(new Error(`Windows SAPI synthesis timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending = { id, resolve: resolvePromise, reject: rejectPromise, timer };
      const line = `${JSON.stringify({ id, rate: sapiRate, textB64 })}\n`;
      proc.stdin.write(line, "utf8", (err) => {
        if (err && this.pending?.id === id) {
          this.failAndReset(new Error(`Failed to write to Windows SAPI worker: ${err.message}`));
        }
      });
    });
  }
}

export interface OsSpeechExecResult {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export type OsSpeechExecFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true },
) => Promise<OsSpeechExecResult>;

function defaultExecBuffer(
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true },
): Promise<OsSpeechExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      file,
      [...args],
      {
        encoding: "buffer",
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        windowsHide: options.windowsHide,
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(err);
          return;
        }
        resolvePromise({
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
          stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? ""),
        });
      },
    );
  });
}

/**
 * Decodes a standard PCM16LE RIFF/WAVE buffer (e.g. from `espeak-ng --stdout`, macOS `say`,
 * or Windows SAPI `SpeechSynthesizer`) into mono `Float32Array` samples and sample rate.
 */
export function decodePcm16WavBuffer(wav: Buffer): SpokenAudio {
  if (wav.byteLength < 44) {
    throw new Error("OS TTS returned truncated WAV output.");
  }
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("OS TTS did not return a RIFF/WAVE audio payload.");
  }

  let sampleRate = 22_050;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const chunkId = wav.toString("ascii", offset, offset + 4);
    const rawSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && bodyStart + 16 <= wav.byteLength) {
      channels = Math.max(1, wav.readUInt16LE(bodyStart + 2));
      sampleRate = Math.max(8_000, Math.min(48_000, wav.readUInt32LE(bodyStart + 4)));
      bitsPerSample = wav.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      // Streaming stdout WAV tools (like espeak-ng --stdout) often write 0x7ffff000 as placeholder size.
      const remaining = wav.byteLength - bodyStart;
      dataLength = rawSize > 0 && rawSize <= remaining ? rawSize : remaining;
      break;
    }
    const advance = rawSize + (rawSize % 2);
    if (advance <= 0 || bodyStart + advance > wav.byteLength) {
      break;
    }
    offset = bodyStart + advance;
  }

  if (dataOffset < 0 || dataLength < 2) {
    throw new Error("OS TTS WAV output contained no PCM audio samples.");
  }
  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported OS TTS WAV bit depth: ${bitsPerSample}-bit.`);
  }

  const bytesPerFrame = channels * 2;
  const frameCount = Math.floor(dataLength / bytesPerFrame);
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    const framePos = dataOffset + i * bytesPerFrame;
    for (let ch = 0; ch < channels; ch += 1) {
      const s = wav.readInt16LE(framePos + ch * 2);
      sum += s < 0 ? s / 32768 : s / 32767;
    }
    samples[i] = sum / channels;
  }
  return { samples, sampleRate };
}

export interface DetectedOsSpeechProvider {
  readonly platform: "linux" | "darwin" | "win32";
  readonly engine: "espeak-ng" | "espeak" | "say" | "sapi";
  readonly binaryPath: string;
  readonly label: string;
}

/** Detects a real installed OS speech synthesis engine (zero downloads, zero synthetic oscillators). */
export function detectOsSpeechProvider(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
}): DetectedOsSpeechProvider | null {
  const platform = options?.platform ?? process.platform;
  const exists = options?.exists ?? existsSync;

  if (platform === "linux") {
    for (const candidate of LINUX_ESPEAK_CANDIDATES) {
      if (exists(candidate)) {
        const isNg = candidate.endsWith("espeak-ng");
        return {
          platform: "linux",
          engine: isNg ? "espeak-ng" : "espeak",
          binaryPath: candidate,
          label: isNg ? "Light OS Voice (espeak-ng)" : "Light OS Voice (espeak)",
        };
      }
    }
    return null;
  }

  if (platform === "darwin") {
    if (exists(MACOS_SAY_BINARY)) {
      return {
        platform: "darwin",
        engine: "say",
        binaryPath: MACOS_SAY_BINARY,
        label: "Light OS Voice (macOS say)",
      };
    }
    return null;
  }

  if (platform === "win32") {
    try {
      const psPath = windowsSystemProgram("powershell.exe", options?.env ?? process.env);
      if (exists(psPath)) {
        return {
          platform: "win32",
          engine: "sapi",
          binaryPath: psPath,
          label: "Light OS Voice (Windows SAPI)",
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}

function espeakVoiceForLanguage(language: LanguageCode): string {
  if (language === "ja") return "ja";
  if (language === "zh") return "cmn";
  return "en-us";
}

export interface OsSpeechVoiceOptions {
  readonly provider?: DetectedOsSpeechProvider | null;
  readonly speed?: number;
  readonly timeoutMs?: number;
  readonly coldStartTimeoutMs?: number;
  readonly execImpl?: OsSpeechExecFn;
  readonly spawnImpl?: OsSpeechSpawnFn;
}

/**
 * Real OS speech synthesizer `VoiceBackend` (`kind: "light-os"`):
 * - Linux: `/usr/bin/espeak-ng --stdout` (zero shell, zero temp files)
 * - macOS: `/usr/bin/say`
 * - Windows: `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` + `System.Speech` SAPI
 *
 * Produces genuine spoken PCM speech waveforms — NEVER synthetic sine-wave oscillators.
 */
export class OsSpeechVoice implements VoiceBackend {
  readonly kind: VoiceBackendKind = "light-os";
  readonly isGpuBacked = false;
  readonly label: string;
  private readonly provider: DetectedOsSpeechProvider;
  private readonly speed: number;
  private readonly timeoutMs: number;
  private readonly execImpl: OsSpeechExecFn;
  private readonly usesCustomExec: boolean;
  private readonly winWorker: WinSapiWorker | null;
  private disposed = false;

  constructor(options: OsSpeechVoiceOptions = {}) {
    const detected = options.provider ?? detectOsSpeechProvider();
    if (!detected) {
      throw new Error("No OS speech synthesizer available on this platform.");
    }
    this.provider = detected;
    this.label = detected.label;
    this.speed =
      typeof options.speed === "number" && Number.isFinite(options.speed)
        ? Math.max(0.6, Math.min(1.6, options.speed))
        : 1.0;
    this.timeoutMs = Math.max(
      1_000,
      Math.min(30_000, Math.trunc(options.timeoutMs ?? DEFAULT_SYNTH_TIMEOUT_MS)),
    );
    this.usesCustomExec = options.execImpl !== undefined;
    this.execImpl = options.execImpl ?? defaultExecBuffer;
    this.winWorker =
      detected.platform === "win32" && !this.usesCustomExec
        ? new WinSapiWorker({
            binaryPath: detected.binaryPath,
            spawnImpl: options.spawnImpl ?? defaultSpawnWorker,
            steadyTimeoutMs: this.timeoutMs,
            coldStartTimeoutMs: options.coldStartTimeoutMs,
          })
        : null;
  }

  static detect(options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
  }): OsSpeechVoice | null {
    const provider = detectOsSpeechProvider(options);
    return provider ? new OsSpeechVoice({ provider }) : null;
  }

  supports(language: LanguageCode): boolean {
    return language === "en" || language === "ja" || language === "zh";
  }

  readsOnlyLatin(language: LanguageCode): boolean {
    return language !== "ja" && language !== "zh";
  }

  modelsMissing(): readonly never[] {
    return [];
  }

  warm(): Promise<void> {
    return Promise.resolve();
  }

  rest(): Promise<void> {
    this.winWorker?.stop();
    return Promise.resolve();
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.winWorker?.dispose();
    return Promise.resolve();
  }

  async synthesize(
    sentence: string,
    language: LanguageCode = "en",
    prosody?: ProsodyHints,
  ): Promise<SpokenAudio> {
    if (this.disposed) {
      throw new Error("OsSpeechVoice has been disposed.");
    }
    const clean = (this.readsOnlyLatin(language) ? latinToSay(sentence) : sentence).replace(/\0/g, " ").trim();
    if (!clean) {
      return { samples: new Float32Array(0), sampleRate: 22_050 };
    }
    const rateScale = Math.max(
      0.65,
      Math.min(1.5, this.speed * (prosody?.speedScale ?? 1.0)),
    );
    const execOpts = {
      timeout: this.timeoutMs,
      maxBuffer: MAX_WAV_BUFFER_BYTES,
      windowsHide: true as const,
    };

    if (this.provider.platform === "linux") {
      const wpm = Math.max(90, Math.min(320, Math.round(170 * rateScale)));
      const { stdout } = await this.execImpl(
        this.provider.binaryPath,
        ["--stdout", "-v", espeakVoiceForLanguage(language), "-s", String(wpm), "--", clean],
        execOpts,
      );
      return decodePcm16WavBuffer(stdout);
    }

    if (this.provider.platform === "darwin") {
      const wpm = Math.max(100, Math.min(320, Math.round(180 * rateScale)));
      const tmpWav = join(tmpdir(), `astra-os-tts-${randomUUID()}.wav`);
      try {
        await this.execImpl(
          this.provider.binaryPath,
          ["-o", tmpWav, "--data-format=LEI16@22050", "-r", String(wpm), "--", clean],
          execOpts,
        );
        const bytes = await readFile(tmpWav);
        return decodePcm16WavBuffer(bytes);
      } finally {
        await rm(tmpWav, { force: true }).catch(() => undefined);
      }
    }

    // Windows SAPI via System.Speech.Synthesis.SpeechSynthesizer (UTF-8 Base64 text, zero interpolation).
    const textB64 = Buffer.from(clean, "utf8").toString("base64");
    const sapiRate = Math.max(-5, Math.min(5, Math.round((rateScale - 1.0) * 6)));
    if (this.winWorker) {
      const wavBytes = await this.winWorker.synthesize(textB64, sapiRate);
      return decodePcm16WavBuffer(wavBytes);
    }
    const psScript = [
      "Add-Type -AssemblyName System.Speech;",
      "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;",
      `$s.Rate = ${sapiRate};`,
      "$ms = New-Object System.IO.MemoryStream;",
      "$s.SetOutputToWaveStream($ms);",
      `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${textB64}'));`,
      "$s.Speak($t);",
      "$s.Dispose();",
      "[System.Console]::Out.Write([System.Convert]::ToBase64String($ms.ToArray()));",
    ].join(" ");
    const { stdout } = await this.execImpl(
      this.provider.binaryPath,
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      execOpts,
    );
    const wavBytes = Buffer.from(stdout.toString("utf8").trim(), "base64");
    return decodePcm16WavBuffer(wavBytes);
  }

  async *synthesizeStream(
    sentence: string,
    language: LanguageCode = "en",
    prosody?: ProsodyHints,
  ): AsyncIterable<SpokenAudioStreamChunk> {
    const audio = await this.synthesize(sentence, language, prosody);
    if (audio.samples.length === 0) return;
    const chunkLen = Math.max(160, Math.round((audio.sampleRate * STREAM_CHUNK_MS) / 1000));
    let chunkIndex = 0;
    for (let offset = 0; offset < audio.samples.length; offset += chunkLen) {
      const slice = audio.samples.subarray(
        offset,
        Math.min(audio.samples.length, offset + chunkLen),
      );
      yield {
        samples: slice,
        sampleRate: audio.sampleRate,
        chunkIndex,
        ...(chunkIndex === 0 ? { text: sentence } : {}),
        partialPcm: true,
      };
      chunkIndex += 1;
    }
  }
}

/**
 * Returns an honest, human-readable active TTS engine name for Settings UI and telemetry.
 */
export function describeVoiceBackendEngine(backend: VoiceBackend | null | undefined): string {
  if (!backend) return "Unavailable — install a voice backend";
  if ((backend.modelsMissing?.().length ?? 0) > 0) {
    return "Unavailable — install a voice backend";
  }
  if (backend.kind === "onnx-cpu") return "Kokoro ONNX";
  if (backend.kind === "light-os") return backend.label || "Light OS Voice (espeak-ng)";
  if (backend.kind === "expressive-gpu-local" || backend.kind === "expressive-gpu-lan") {
    return "Expressive GPU TTS";
  }
  if (backend.kind === "full-python") return "Full Voice (Qwen3-TTS)";
  const label = backend.label.trim();
  if (/kokoro|onnx/i.test(label)) return "Kokoro ONNX";
  return label || "Local Voice Backend";
}
