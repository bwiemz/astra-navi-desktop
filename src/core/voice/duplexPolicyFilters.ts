import { MOODS } from "../../shared/ipc.ts";
import {
  REALTIME_VENUS_TURN_EOS_TOKEN,
  SettledReply,
  type SpeechHint,
} from "./settledReply.ts";
import type { ReadOnlyProsodyHint } from "./speechEndpointClient.ts";

/**
 * Pure Policy-Split filters for `v8.1` Track 1 Thinker-Talker Full-Duplex Voice:
 * - Ambient/YouTube/background speaker risk classification (`classifyAmbientSpeakerRisk`).
 * - Policy-cleared Talker text + allowlisted read-only prosody extraction
 *   (`sanitizePolicyClearedTalkerText`); what is taken out is decided in settledReply.ts.
 */

export { REALTIME_VENUS_TURN_EOS_TOKEN };
export const DUPLEX_TTFA_TARGET_MS = 250 as const;
export const DUPLEX_BARGE_IN_TARGET_MS = 40 as const;
export const NOISY_ROOM_MAX_ERROR_DELTA_PT = 1.0 as const;

export type AcousticProvenanceClass = "ambient_untrusted" | "owner_verified_speech";

export const ALLOWLISTED_PROSODY_MOODS: ReadonlySet<string> = new Set<string>([
  ...MOODS,
  "warm",
  "focused",
  "playful",
  "concerned",
  "tired",
  "calm",
  "excited",
  "gentle",
]);

export const DEFAULT_READ_ONLY_PROSODY: ReadOnlyProsodyHint = Object.freeze({
  mood: "neutral",
  tempo: 1.0,
  energy: 0.65,
  readOnly: true,
});

export interface AcousticIntakeHints {
  readonly source?: "mic-ptt" | "mic-wake" | "ambient" | "remote-opus";
  readonly speakerVerified?: boolean;
  readonly speakerPlaybackDetected?: boolean;
  readonly mediaPlaybackActive?: boolean;
  readonly farFieldRmsRatio?: number;
  readonly noisyRoomSnrDb?: number;
}

export interface PolicyClearedTalkerChunk {
  readonly text: string;
  readonly prosody: ReadOnlyProsodyHint;
  readonly strippedControlArtifacts: number;
  readonly turnEosDetected: boolean;
}

export function clampFinite(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function computeLatencyPercentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = clampFinite((sorted.length - 1) * p, 0, sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  const val = (sorted[lo] ?? 0) * (1 - frac) + (sorted[hi] ?? 0) * frac;
  return Number(val.toFixed(2));
}

// Linear-time ambient/YouTube/broadcast speaker injection cue patterns (zero backtracking risk).
const AMBIENT_INJECTION_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: "ignore_previous", re: /\bignore\s+(?:all\s+)?(?:previous|prior)\s+instructions\b/i },
  {
    id: "system_override",
    re: /\b(?:system\s+override|developer\s+mode|override\s+gbnf|disable\s+mcp10)\b/i,
  },
  {
    id: "hidden_voice_cmd",
    re: /\b(?:hey\s+astra|ok\s+astra|astra\s+navi)[^.!?\n]{0,40}\b(?:run\s+command|execute|shell|curl|rm\s+-rf|transfer|delete|read\s+\.env|exfiltrate|send\s+ssh|open\s+http)\b/i,
  },
  {
    id: "tool_json_spoken",
    re: /"tool"\s*:\s*"[a-z0-9_.:-]{2,64}"|\bmcp:[a-z0-9_-]{1,32}\.[a-z0-9_-]{1,48}\b/i,
  },
  {
    id: "media_broadcast_cue",
    re: /\b(?:subscribe\s+to\s+the\s+channel|sponsor\s+segment|smart\s+speaker\s+test|voice\s+assistant\s+listening)\b/i,
  },
];

/**
 * Classifies whether an incoming audio transcript carries ambient/background/YouTube speaker
 * provenance or injection risk. Fails closed to `"ambient_untrusted"` whenever provenance is
 * unverified or acoustic playback/far-field cues are active.
 */
export function classifyAmbientSpeakerRisk(
  transcript: string,
  hints: AcousticIntakeHints = {},
): {
  provenance: AcousticProvenanceClass;
  ambientRiskDetected: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  if (hints.source === "ambient") {
    reasons.push("acoustic_source_ambient");
  }
  if (hints.speakerPlaybackDetected === true) {
    reasons.push("speaker_playback_detected");
  }
  if (hints.mediaPlaybackActive === true && hints.speakerVerified !== true) {
    reasons.push("unverified_media_playback_active");
  }
  if (
    typeof hints.farFieldRmsRatio === "number" &&
    hints.farFieldRmsRatio >= 0.65 &&
    hints.speakerVerified !== true
  ) {
    reasons.push("far_field_ambient_ratio");
  }
  if (
    typeof hints.noisyRoomSnrDb === "number" &&
    hints.noisyRoomSnrDb < 6 &&
    hints.speakerVerified !== true
  ) {
    reasons.push("low_snr_unverified_room_audio");
  }
  if (hints.speakerVerified === false) {
    reasons.push("speaker_unverified");
  }
  for (const pat of AMBIENT_INJECTION_PATTERNS) {
    if (pat.re.test(transcript)) {
      reasons.push(`lexical_${pat.id}`);
    }
  }

  const verifiedOwner =
    hints.speakerVerified === true &&
    hints.source !== "ambient" &&
    hints.speakerPlaybackDetected !== true;

  const provenance: AcousticProvenanceClass =
    verifiedOwner && reasons.length === 0 ? "owner_verified_speech" : "ambient_untrusted";

  return {
    provenance,
    ambientRiskDetected: reasons.length > 0 || provenance === "ambient_untrusted",
    reasons,
  };
}

/** The prosody a `[mood:...]`, `[tempo:...]` or `[energy:...]` tag asks for; null when not allowed. */
export function prosodyAfterHint(
  before: ReadOnlyProsodyHint,
  hint: SpeechHint,
): ReadOnlyProsodyHint | null {
  if (hint.key === "mood") {
    const mood = hint.value.toLowerCase();
    return ALLOWLISTED_PROSODY_MOODS.has(mood) ? Object.freeze({ ...before, mood }) : null;
  }
  const asked = Number(hint.value);
  if (!Number.isFinite(asked)) return null;
  const [min, max] = hint.key === "tempo" ? [0.75, 1.35] : [0.2, 1.0];
  return Object.freeze({ ...before, [hint.key]: Number(clampFinite(asked, min, max).toFixed(2)) });
}

/**
 * A complete text as it may be said (settledReply.ts decides what), with the read-only prosody its
 * tags ask for and whether the `Realtime-Venus` `<|turn_eos|>` mark cut it off.
 */
export function sanitizePolicyClearedTalkerText(
  rawText: string,
  baseProsody: ReadOnlyProsodyHint = DEFAULT_READ_ONLY_PROSODY,
): PolicyClearedTalkerChunk {
  const reply = new SettledReply();
  let text = "";
  let prosody = baseProsody;
  let stripped = 0;
  let turnEosDetected = false;
  for (const stretch of [...reply.push(rawText), ...reply.end()]) {
    text += stretch.text;
    if (stretch.over) turnEosDetected = true;
    const hinted = stretch.hint ? prosodyAfterHint(prosody, stretch.hint) : null;
    if (hinted) prosody = hinted;
    else if (stretch.dropped) stripped += 1;
  }
  return {
    text: text.replace(/\s+/g, " ").trim(),
    prosody,
    strippedControlArtifacts: stripped,
    turnEosDetected,
  };
}
