import { MOODS } from "../../shared/ipc.ts";
import type { ReadOnlyProsodyHint } from "./speechEndpointClient.ts";

/**
 * Pure Policy-Split filters for `v8.1` Track 1 Thinker-Talker Full-Duplex Voice:
 * - Ambient/YouTube/background speaker risk classification (`classifyAmbientSpeakerRisk`).
 * - Policy-cleared Talker text + allowlisted read-only prosody extraction
 *   (`sanitizePolicyClearedTalkerText`), stripping tool JSON, `<tool_call>`, `<think>`,
 *   and chat-template/control markers and recognizing `Realtime-Venus` `<|turn_eos|>`.
 */

export const REALTIME_VENUS_TURN_EOS_TOKEN = "<|turn_eos|>" as const;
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

const EMBEDDED_TOOL_JSON_HEAD_RE =
  /^\{\s*"(?:tool|name|function|arguments|gbnf|mcp_tool)"\s*:/i;

/**
 * Linear-time brace-balanced stripper for embedded JSON tool/function-call objects
 * (handles arbitrarily nested `{"tool":"run_command","arguments":{"command":"..."}}` payloads).
 */
export function stripEmbeddedToolJsonObjects(input: string): {
  text: string;
  strippedCount: number;
} {
  let out = "";
  let i = 0;
  let strippedCount = 0;
  while (i < input.length) {
    if (input[i] === "{") {
      const probe = input.slice(i, i + 48);
      if (EMBEDDED_TOOL_JSON_HEAD_RE.test(probe)) {
        let depth = 0;
        let inStr = false;
        let escaped = false;
        let j = i;
        const limit = Math.min(input.length, i + 4_096);
        while (j < limit) {
          const ch = input[j] ?? "";
          if (inStr) {
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === '"') {
              inStr = false;
            }
          } else if (ch === '"') {
            inStr = true;
          } else if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
              j += 1;
              break;
            }
          }
          j += 1;
        }
        strippedCount += 1;
        out += " ";
        i = j;
        continue;
      }
    }
    out += input[i] ?? "";
    i += 1;
  }
  return { text: out, strippedCount };
}

/**
 * Finds the first safe streaming clause cut index outside open `[...]`, `{...}`, or `<...>`
 * delimiters so prosody tags (`[mood:warm]`) and embedded JSON tool payloads are never split mid-token.
 */
export function findSafeClauseSplitIndex(buffer: string, preferEarlyFlush: boolean): number {
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  let lastSafeSpace = -1;

  for (let i = 0; i < buffer.length; i += 1) {
    const ch = buffer[i] ?? "";
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth -= 1;
      continue;
    }
    if (ch === "<") {
      angleDepth += 1;
      continue;
    }
    if (ch === ">" && angleDepth > 0) {
      angleDepth -= 1;
      continue;
    }

    if (bracketDepth > 0 || braceDepth > 0 || angleDepth > 0) continue;

    if (ch === " " && i >= 12) {
      lastSafeSpace = i;
    }

    const nextCh = buffer[i + 1] ?? "";
    const isIntraTokenDot = ch === "." && nextCh.length > 0 && /[a-z0-9]/i.test(nextCh);
    const isClausePunct =
      (ch === "." && !isIntraTokenDot) ||
      ch === "!" ||
      ch === "?" ||
      ch === ";" ||
      ch === "," ||
      ch === "\u3002" ||
      ch === "\uff01" ||
      ch === "\uff1f" ||
      ch === "\n";
    if (isClausePunct && i >= 4) {
      return i + 1;
    }
  }

  if (preferEarlyFlush && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0) {
    if (buffer.length >= 24 && lastSafeSpace >= 12) {
      return lastSafeSpace + 1;
    }
  }
  return -1;
}

/**
 * Strips all embedded tool JSON, `<tool_call>` blocks, chat-template markers, `<think>` blocks,
 * and non-allowlisted control directives from assistant text, extracting strictly allowlisted
 * read-only prosody hints (`[mood:...]`, `[[mood]]`, `[tempo:...]`, `[energy:...]`) and
 * detecting `Realtime-Venus` `<|turn_eos|>` cutoff tokens.
 */
export function sanitizePolicyClearedTalkerText(
  rawText: string,
  baseProsody: ReadOnlyProsodyHint = DEFAULT_READ_ONLY_PROSODY,
): PolicyClearedTalkerChunk {
  let working = rawText;
  let stripped = 0;
  let turnEosDetected = false;

  // 1. Detect Realtime-Venus `<|turn_eos|>` stale-speech cutoff and drop anything after it.
  const eosIdx = working.indexOf(REALTIME_VENUS_TURN_EOS_TOKEN);
  if (eosIdx !== -1) {
    turnEosDetected = true;
    working = working.slice(0, eosIdx);
  }

  // 2. Strip any embedded `<think>...</think>` or `<tool_call>...</tool_call>` blocks.
  const blockPatterns: readonly RegExp[] = [
    /<think(?:\s[^>]*)?>[\s\S]*?(?:<\/think\s*>|$)/gi,
    /<tool_call(?:\s[^>]*)?>[\s\S]*?(?:<\/tool_call\s*>|$)/gi,
    /<function_call(?:\s[^>]*)?>[\s\S]*?(?:<\/function_call\s*>|$)/gi,
    /```(?:json|tool|gbnf|bash|sh)?[\s\S]*?```/gi,
  ];
  for (const re of blockPatterns) {
    working = working.replace(re, () => {
      stripped += 1;
      return " ";
    });
  }

  // 3. Strip nested JSON tool-call objects and MCP/system control tokens.
  const jsonStripped = stripEmbeddedToolJsonObjects(working);
  working = jsonStripped.text;
  stripped += jsonStripped.strippedCount;

  const inlineControlPatterns: readonly RegExp[] = [
    /<\|[a-z0-9_:-]{1,40}\|>/gi,
    /<<\/?SYS>>/gi,
    /\[(?:SYSTEM|TOOL|TOOL_CALL|GBNF|EXEC|MCP10_BYPASS)[^\]]{0,120}\]/gi,
    /\bmcp:[a-z0-9_-]{1,32}\.[a-z0-9_-]{1,48}\b/gi,
  ];
  for (const re of inlineControlPatterns) {
    working = working.replace(re, () => {
      stripped += 1;
      return " ";
    });
  }

  // 4. Parse strictly allowlisted read-only prosody tags ONLY (unable to touch tool logits).
  let mood = baseProsody.mood;
  let tempo = baseProsody.tempo;
  let energy = baseProsody.energy;

  working = working.replace(/\[\[\s*([a-z]{3,14})\s*\]\]/gi, (_m, rawMood: string) => {
    const lower = rawMood.toLowerCase();
    if (ALLOWLISTED_PROSODY_MOODS.has(lower)) {
      mood = lower;
    } else {
      stripped += 1;
    }
    return " ";
  });

  working = working.replace(
    /\[\s*(mood|tempo|energy)\s*:\s*([a-z0-9._-]{1,20})\s*\]/gi,
    (_m, rawKey: string, rawVal: string) => {
      const key = rawKey.toLowerCase();
      if (key === "mood") {
        const lower = rawVal.toLowerCase();
        if (ALLOWLISTED_PROSODY_MOODS.has(lower)) {
          mood = lower;
        } else {
          stripped += 1;
        }
      } else if (key === "tempo") {
        const parsed = Number(rawVal);
        if (Number.isFinite(parsed)) {
          tempo = Number(clampFinite(parsed, 0.75, 1.35).toFixed(2));
        } else {
          stripped += 1;
        }
      } else if (key === "energy") {
        const parsed = Number(rawVal);
        if (Number.isFinite(parsed)) {
          energy = Number(clampFinite(parsed, 0.2, 1.0).toFixed(2));
        } else {
          stripped += 1;
        }
      }
      return " ";
    },
  );

  // Strip any remaining unknown bracketed directive tags `[foo:bar]`.
  working = working.replace(/\[\s*[a-z0-9_-]{2,24}\s*:[^\]]{1,80}\]/gi, () => {
    stripped += 1;
    return " ";
  });

  const cleanText = working.replace(/\s+/g, " ").trim();
  return {
    text: cleanText,
    prosody: Object.freeze({
      mood,
      tempo,
      energy,
      readOnly: true,
    }),
    strippedControlArtifacts: stripped,
    turnEosDetected,
  };
}
