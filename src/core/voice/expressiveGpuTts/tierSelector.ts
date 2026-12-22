import type {
  StreamingTtsProfile,
  StreamingTtsProfileId,
  StreamingTtsTierSelectionOptions,
  StreamingTtsTierSelectionResult,
} from "./types.ts";

const PARALINGUISTIC_TAG_STRIP_RE = /\[(?:laughs|chuckle|sigh|gasp|cough)\]/gi;

export function stripUnsupportedParalinguisticTagsImpl(
  profiles: Readonly<Record<StreamingTtsProfileId, StreamingTtsProfile>>,
  text: string,
  profileId: StreamingTtsProfileId,
): string {
  const profile = profiles[profileId];
  if (profile.supportsParalinguisticTags) return text;
  return text
    .replace(PARALINGUISTIC_TAG_STRIP_RE, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;!?])/g, "$1")
    .trim();
}

export function resolveStreamingTtsProfileImpl(
  engine?: string,
  model?: string,
): StreamingTtsProfileId {
  const combined = `${engine ?? ""} ${model ?? ""}`.toLowerCase();
  if (/\bchatterbox\b/.test(combined)) return "chatterbox-turbo";
  if (/\bqwen3[-_\s]*tts\b/.test(combined)) return "qwen3-tts-0.6b";
  return "kokoro-82m";
}

export function selectStreamingTtsTierImpl(
  profiles: Readonly<Record<StreamingTtsProfileId, StreamingTtsProfile>>,
  options: StreamingTtsTierSelectionOptions = {},
): StreamingTtsTierSelectionResult {
  const requested: StreamingTtsProfileId =
    options.requestedProfile && Object.hasOwn(profiles, options.requestedProfile)
      ? options.requestedProfile
      : "kokoro-82m";
  const kokoro = profiles["kokoro-82m"];

  if (requested === "kokoro-82m") {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: false,
      fallbackReason: "default-cpu",
      reason: "Using default 0-VRAM CPU Kokoro-82M streaming TTS.",
    };
  }

  const target = profiles[requested];
  if (options.userOptIn !== true) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "opt-in-required",
      reason: `${target.name} is strictly opt-in; using 0-VRAM CPU Kokoro-82M.`,
    };
  }

  if (options.handsOff === true) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "hands-off",
      reason: "Hands-Off active; yielding expressive GPU TTS to local CPU Kokoro-82M.",
    };
  }

  if (options.gameModeActive === true) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "game-mode",
      reason: "Game Mode active; yielding GPU VRAM to game and using CPU Kokoro-82M.",
    };
  }

  const transport = options.transport ?? "local";
  if (transport === "lan-pinned") {
    if (options.offline === true) {
      return {
        selected: kokoro,
        requested,
        fellBackToCpu: true,
        fallbackReason: "offline-lan",
        reason: "Device is offline; skipping pinned-LAN GPU TTS and using CPU Kokoro-82M.",
      };
    }
    if (options.lanPinnedVerified !== true) {
      return {
        selected: kokoro,
        requested,
        fellBackToCpu: true,
        fallbackReason: "lan-pin-unverified",
        reason: "LAN GPU TTS requires a verified HTTPS DER SHA-256 certificate pin; using CPU Kokoro-82M.",
      };
    }
    return {
      selected: target,
      requested,
      fellBackToCpu: false,
      fallbackReason: "none",
      reason: `Approved pinned-LAN ${target.name} (${target.license}).`,
    };
  }

  // Local GPU tier checks
  const totalVramGb =
    typeof options.totalVramGb === "number" && Number.isFinite(options.totalVramGb)
      ? options.totalVramGb
      : 0;
  if (totalVramGb < target.minVramGb) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "insufficient-vram",
      reason: `${target.name} requires >= ${target.minVramGb} GB VRAM (detected ${totalVramGb.toFixed(1)} GB); using CPU Kokoro-82M.`,
    };
  }

  const brainB =
    typeof options.coResidentBrainParamsB === "number" &&
    Number.isFinite(options.coResidentBrainParamsB)
      ? options.coResidentBrainParamsB
      : 0;

  // H1.4 kill-criterion: Chatterbox Turbo (~2.5-3.5 GB) co-resident with >= 9B brain on <= 16 GB VRAM
  // risks OOM / paging; yield cleanly to 0-VRAM CPU Kokoro-82M.
  if (requested === "chatterbox-turbo" && totalVramGb < 20 && brainB >= 9) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "vram-coresidency-kill-criterion",
      reason: `Chatterbox Turbo (~${target.estimatedVramGb.toFixed(1)} GB VRAM) co-resident with ${brainB}B brain on ${totalVramGb.toFixed(1)} GB GPU violates VRAM safety budget; falling back to CPU Kokoro-82M.`,
    };
  }

  // VO-8b / 24 GB kill-criterion: never co-load GPU TTS beside >= 27B / 30B Thinker on < 30 GB VRAM.
  if (totalVramGb < 30 && brainB >= 27) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "vram-coresidency-kill-criterion",
      reason: `Refused co-loading ${target.name} beside ${brainB}B brain on ${totalVramGb.toFixed(1)} GB GPU; falling back to 0-VRAM CPU Kokoro-82M.`,
    };
  }

  if (
    typeof options.freeVramGb === "number" &&
    Number.isFinite(options.freeVramGb) &&
    options.freeVramGb < target.minFreeVramGb
  ) {
    return {
      selected: kokoro,
      requested,
      fellBackToCpu: true,
      fallbackReason: "insufficient-free-vram",
      reason: `Free VRAM (${options.freeVramGb.toFixed(2)} GB) is below ${target.minFreeVramGb.toFixed(1)} GB required by ${target.name}; using CPU Kokoro-82M.`,
    };
  }

  return {
    selected: target,
    requested,
    fellBackToCpu: false,
    fallbackReason: "none",
    reason: `Approved local ${target.name} (${target.license}, ${totalVramGb.toFixed(1)} GB VRAM).`,
  };
}
