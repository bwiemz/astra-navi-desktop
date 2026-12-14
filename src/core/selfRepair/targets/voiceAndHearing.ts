/**
 * Repair targets for her voice (text to speech) and hearing (speech to text), shared by the
 * background service and the desktop app. Each host supplies a small API; the targets hold the
 * fixed list of fixes and the harmless checks. Nothing here plays sound.
 */

import { resampleLinear } from "../../voiceWav.ts";
import type { RepairClock } from "../clock.ts";
import { waitUntil } from "../gates.ts";
import type { ErrorClass } from "../signature.ts";
import {
  IN_USE_WAIT_CAP_MS,
  RepairStepSkipped,
  type ProbeResult,
  type RepairFix,
  type RepairTarget,
} from "../supervisor.ts";

export const TEST_PHRASE = "Testing one two three.";

export interface VoiceRepairApi {
  /** Lets the current voice go; the next use builds a fresh one. */
  rebuild(): Promise<void>;
  /** Speaks `TEST_PHRASE` into memory: never played, never broadcast. */
  synthTest(): Promise<{ samples: Float32Array; sampleRate: number }>;
  state(): "off" | "ok" | "broken";
  /** Drops optional GPU speech for now, in memory only; never changes a setting. */
  cpuFallback?(): Promise<void>;
  /** The class of the last failure, never its text. */
  lastErrorClass(): ErrorClass | null;
  /**
   * Why no fix here can help just now (offline mode barred a file the voice wanted), or null: a
   * job then stops with this note and no report (item 7).
   */
  cantFixHere?(): string | null;
  /** True while her speech runs on the graphics card. */
  usesGpu?(): boolean;
}

export interface HearingRepairApi {
  rebuild(): Promise<void>;
  /** The words in 16 kHz mono sound. */
  transcribe(samples16k: Float32Array): Promise<string>;
  state(): "off" | "ok" | "broken";
  lastErrorClass(): ErrorClass | null;
}

const REBUILD_LATER_WAIT_MS = 30_000;
/** How often a rebuild waiting for the part to fall quiet looks again. */
const IN_USE_RECHECK_MS = 1_000;
const VERIFY_TIMEOUT_MS = 60_000;
const MIN_RMS = 0.01;
const MIN_SECONDS = 0.3;
const HEARING_RATE = 16_000;
const VOICE_WHAT = "a test phrase made in memory";
const HEARING_ROUND_TRIP_WHAT = "it heard a test phrase";
const HEARING_SILENCE_WHAT = "it loaded and ran on silence";
const PHRASE_WORDS: readonly string[] = ["testing", "one", "two", "three"];

/** True when the sound is loud enough and long enough to be speech and not silence. */
export function isAudibleSpeech(samples: Float32Array, sampleRate: number): boolean {
  if (samples.length === 0 || sampleRate <= 0) return false;
  if (samples.length / sampleRate <= MIN_SECONDS) return false;
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length) > MIN_RMS;
}

function heardPhraseWord(transcript: string): boolean {
  const words = transcript.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.some((word) => PHRASE_WORDS.includes(word));
}

function probeOf(
  state: "off" | "ok" | "broken",
  lastErrorClass: () => ErrorClass | null,
): ProbeResult {
  if (state === "off") return { state: "off" };
  if (state === "ok") return { state: "ok" };
  return { state: "broken", errorClass: lastErrorClass() ?? "other" };
}

/** The target's own `inUse`, read live: a host may add it after the target is made. */
function targetInUse(target: RepairTarget): boolean {
  return target.inUse?.() === true;
}

const STILL_IN_USE = "It stayed in use, so it was not restarted.";
const GATES_CHANGED = "A hold, a game or safe mode began while it waited, so it was not restarted.";

/**
 * `inUse` is read when the rebuild is about to run, not only at the supervisor's gate: a sentence
 * or his speech that began since (during the link's round trips, or the 30 s wait) is never cut
 * off, but the wait for quiet ends at `IN_USE_WAIT_CAP_MS` (I5). After any wait the step's gates
 * are read again (T11): a hold, a game or safe mode that began meanwhile skips the step. A
 * stopped job's wait ends with its signal, and then nothing is rebuilt.
 */
function rebuildFixes(
  rebuild: () => Promise<void>,
  clock: RepairClock,
  gpu: () => boolean,
  inUse: () => boolean,
): RepairFix[] {
  const rebuildWhenQuiet = async (
    signal: AbortSignal,
    gates: (() => Promise<boolean>) | undefined,
    waited: boolean,
  ): Promise<void> => {
    const since = clock.now();
    let quietWait = false;
    const quiet = (): boolean => {
      if (!inUse()) return true;
      quietWait = true;
      return clock.now() - since >= IN_USE_WAIT_CAP_MS;
    };
    if (!(await waitUntil(quiet, clock, signal, IN_USE_RECHECK_MS))) return;
    if (inUse()) throw new RepairStepSkipped(STILL_IN_USE);
    if ((waited || quietWait) && gates !== undefined && !(await gates())) {
      if (signal.aborted) return;
      throw new RepairStepSkipped(GATES_CHANGED);
    }
    await rebuild();
  };
  return [
    {
      id: "rebuild",
      get gpu() {
        return gpu();
      },
      restartType: true,
      run: (signal, gates) => rebuildWhenQuiet(signal, gates, false),
    },
    {
      id: "rebuild-later",
      get gpu() {
        return gpu();
      },
      restartType: true,
      run: async (signal, gates) => {
        await clock.sleep(REBUILD_LATER_WAIT_MS, signal);
        if (signal.aborted) return;
        await rebuildWhenQuiet(signal, gates, true);
      },
    },
  ];
}

export function voiceTarget(
  host: "desktop" | "daemon",
  api: VoiceRepairApi,
  clock: RepairClock,
): RepairTarget {
  const usesGpu = (): boolean => api.usesGpu?.() === true;
  const target: RepairTarget = {
    id: { kind: "voice", host },
    probe: () => Promise.resolve(probeOf(api.state(), () => api.lastErrorClass())),
    fixes(): readonly RepairFix[] {
      const fixes = rebuildFixes(
        () => api.rebuild(),
        clock,
        usesGpu,
        () => targetInUse(target),
      );
      const fallback = api.cpuFallback;
      if (fallback) {
        fixes.push({
          id: "cpu-voice",
          gpu: false,
          restartType: false,
          workaround: true,
          run: () => fallback.call(api),
        });
      }
      return fixes;
    },
    async verify() {
      try {
        const { samples, sampleRate } = await api.synthTest();
        if (!isAudibleSpeech(samples, sampleRate)) {
          return { ok: false, what: VOICE_WHAT, detail: "it made only silence" };
        }
        return { ok: true, what: VOICE_WHAT };
      } catch {
        return { ok: false, what: VOICE_WHAT, detail: "it could not make speech" };
      }
    },
    get verifyUsesGpu() {
      return usesGpu();
    },
    verifyTimeoutMs: VERIFY_TIMEOUT_MS,
    voiceOrHearing: true,
    standDown: () => api.cantFixHere?.() ?? null,
  };
  return target;
}

export function hearingTarget(
  host: "desktop" | "daemon",
  api: HearingRepairApi,
  clock: RepairClock,
  voice?: VoiceRepairApi,
): RepairTarget {
  /** The test phrase as 16 kHz sound, or null when the voice cannot make it. */
  const phrase = async (): Promise<Float32Array | null> => {
    if (voice === undefined || voice.state() !== "ok") return null;
    try {
      const { samples, sampleRate } = await voice.synthTest();
      if (!isAudibleSpeech(samples, sampleRate)) return null;
      return resampleLinear(samples, sampleRate, HEARING_RATE);
    } catch {
      return null;
    }
  };
  const target: RepairTarget = {
    id: { kind: "hearing", host },
    probe: () => Promise.resolve(probeOf(api.state(), () => api.lastErrorClass())),
    fixes: () =>
      rebuildFixes(
        () => api.rebuild(),
        clock,
        () => false,
        () => targetInUse(target),
      ),
    async verify() {
      const spoken = await phrase();
      try {
        if (spoken === null) {
          await api.transcribe(new Float32Array(HEARING_RATE));
          return { ok: true, what: HEARING_SILENCE_WHAT };
        }
        const heard = await api.transcribe(spoken);
        if (!heardPhraseWord(heard)) {
          return {
            ok: false,
            what: HEARING_ROUND_TRIP_WHAT,
            detail: "it did not hear the test phrase",
          };
        }
        return { ok: true, what: HEARING_ROUND_TRIP_WHAT };
      } catch {
        return {
          ok: false,
          what: spoken === null ? HEARING_SILENCE_WHAT : HEARING_ROUND_TRIP_WHAT,
          detail: "it could not listen",
        };
      }
    },
    // The round trip speaks through the voice, which may be on the card; read when a check starts.
    get verifyUsesGpu() {
      return voice?.usesGpu?.() === true;
    },
    verifyTimeoutMs: VERIFY_TIMEOUT_MS,
    voiceOrHearing: true,
  };
  return target;
}
