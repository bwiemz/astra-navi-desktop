import "./subtitles.css";
import type {
  CharacterState,
  CharacterVoiceCue,
  CharacterVoiceProsody,
} from "../../core/characterState.ts";
import {
  resolveSubtitleCharacterHud,
  type LiveSubtitlesMode,
  type LiveSubtitlesOverlayPayload,
  type LiveSubtitlesState,
  type SubtitleCaptionItem,
  type SubtitleCharacterHudState,
} from "../../shared/liveSubtitles.ts";
import type { SubtitlesOverlayBridge } from "../../preload/subtitles.ts";

declare global {
  interface Window {
    aichanSubtitles?: SubtitlesOverlayBridge;
    subtitlesDebug?: () => SubtitlesDebugSnapshot;
  }
}

export interface SubtitleVoiceCueDispatch {
  cue: CharacterVoiceCue;
  prosody: CharacterVoiceProsody;
  state: CharacterState;
  avatarVisible: boolean;
  sequence: number;
}

export interface SubtitlesDebugSnapshot {
  visible: boolean;
  mode: LiveSubtitlesMode;
  dualLine: boolean;
  state: LiveSubtitlesState;
  micMuted: boolean;
  avatarVisible: boolean;
  characterHud: SubtitleCharacterHudState;
  captionCount: number;
  renderedLines: Array<{
    id: number;
    speaker: string;
    speakerLabel: string;
    text: string;
    originalText: string | null;
    language: string | null;
    translated: boolean;
    isFinal: boolean;
  }>;
  updatedAtMs: number;
}

let latestPayload: LiveSubtitlesOverlayPayload = {
  visible: false,
  mode: "ja-en",
  dualLine: true,
  state: "off",
  micMuted: false,
  captions: [],
  updatedAtMs: 0,
  characterState: null,
  avatarVisible: true,
};
let lastEmittedVoiceCueSeq = -1;
const voiceCueListeners = new Set<(event: SubtitleVoiceCueDispatch) => void>();

/** Subscribes to synchronized voice cues emitted from `CharacterStateFrame` updates on the subtitles HUD. */
export function onSubtitleVoiceCue(listener: (event: SubtitleVoiceCueDispatch) => void): () => void {
  voiceCueListeners.add(listener);
  return () => {
    voiceCueListeners.delete(listener);
  };
}

function getOrCreateCharacterPill(stage: HTMLElement, stack: HTMLElement): HTMLElement {
  const existing = document.getElementById("subtitles-character-pill");
  if (existing) return existing;
  const pill = document.createElement("div");
  pill.id = "subtitles-character-pill";
  pill.className = "subtitles-character-pill";
  pill.hidden = true;
  if (typeof stage.insertBefore === "function") {
    stage.insertBefore(pill, stack);
  } else {
    stage.appendChild(pill);
  }
  return pill;
}

function createCaptionCard(item: SubtitleCaptionItem, showDualLine: boolean): HTMLElement {
  const card = document.createElement("div");
  card.className = "subtitle-card";
  if (!item.isFinal) card.classList.add("interim");
  if (item.speaker === "remote") card.classList.add("speaker-remote");
  if (item.speaker === "local") card.classList.add("speaker-local");
  card.dataset["captionId"] = String(item.id);
  card.dataset["speaker"] = item.speaker;
  card.dataset["final"] = item.isFinal ? "true" : "false";

  const showSpeaker = item.speakerLabel.length > 0;
  const showLang = item.translated && item.language && item.language !== "en";
  if (showSpeaker || showLang) {
    const meta = document.createElement("div");
    meta.className = "subtitle-meta";
    if (showSpeaker) {
      const badge = document.createElement("span");
      badge.className = `subtitle-speaker-badge ${item.speaker === "local" ? "local" : "remote"}`;
      badge.textContent = item.speakerLabel;
      meta.appendChild(badge);
    }
    if (showLang && item.language) {
      const langTag = document.createElement("span");
      langTag.className = "subtitle-lang-tag";
      langTag.textContent = `${item.language.toUpperCase()} → EN`;
      meta.appendChild(langTag);
    }
    card.appendChild(meta);
  }

  if (showDualLine && item.originalText) {
    const original = document.createElement("p");
    original.className = "subtitle-original";
    original.textContent = item.originalText;
    card.appendChild(original);
  }

  const primary = document.createElement("p");
  primary.className = "subtitle-primary";
  primary.textContent = item.text;
  card.appendChild(primary);

  return card;
}

/**
 * Renders live subtitle captions and the synchronized character-state pill safely using
 * DOM `textContent` and `dataset` properties only (zero raw HTML parsing sinks).
 * Works coherently even when `avatarVisible: false` (avatar completely hidden).
 */
export function renderSubtitlesOverlay(payload: LiveSubtitlesOverlayPayload): void {
  const hud = resolveSubtitleCharacterHud(payload);
  latestPayload = {
    ...payload,
    captions: payload.captions.map((c) => ({ ...c })),
    characterState: payload.characterState ?? null,
    avatarVisible: hud.avatarVisible,
  };

  if (
    hud.active &&
    hud.state &&
    hud.prosody &&
    hud.voiceCue !== "none" &&
    hud.sequence !== lastEmittedVoiceCueSeq
  ) {
    lastEmittedVoiceCueSeq = hud.sequence;
    const cueEvent: SubtitleVoiceCueDispatch = {
      cue: hud.voiceCue,
      prosody: hud.prosody,
      state: hud.state,
      avatarVisible: hud.avatarVisible,
      sequence: hud.sequence,
    };
    for (const listener of voiceCueListeners) {
      try {
        listener(cueEvent);
      } catch {
        // Isolate listener failures from overlay rendering.
      }
    }
  }

  if (typeof document === "undefined") return;
  const stage = document.getElementById("subtitles-stage");
  const stack = document.getElementById("subtitles-stack");
  if (!stage || !stack) return;

  const showCharacterPill = hud.active && (payload.visible || hud.forceOverlayVisible);
  const showCaptions = payload.visible && payload.captions.length > 0;
  const effectiveVisible = payload.visible || showCharacterPill;
  const hasContent = showCaptions || showCharacterPill;

  stage.dataset["visible"] = effectiveVisible ? "true" : "false";
  stage.dataset["hasCaptions"] = hasContent ? "true" : "false";
  stage.dataset["mode"] = payload.mode;
  stage.dataset["state"] = payload.state;
  stage.dataset["avatarVisible"] = hud.avatarVisible ? "true" : "false";
  stage.dataset["characterState"] = hud.state ?? "none";
  stage.dataset["voiceCue"] = hud.voiceCue;

  const pill = getOrCreateCharacterPill(stage, stack);
  if (showCharacterPill && hud.state) {
    pill.hidden = false;
    pill.dataset["state"] = hud.state;
    pill.dataset["avatarHidden"] = hud.avatarVisible ? "false" : "true";
    pill.dataset["voiceCue"] = hud.voiceCue;
    pill.dataset["prosody"] = hud.prosody ?? "";

    const badgeEl = document.createElement("span");
    badgeEl.className = "subtitle-state-badge";
    badgeEl.textContent = hud.badge;

    const textEl = document.createElement("span");
    textEl.className = "subtitle-state-text";
    textEl.textContent = hud.text;

    const pillChildren: HTMLElement[] = [badgeEl, textEl];
    if (hud.detail && !hud.text.includes(hud.detail)) {
      const detailEl = document.createElement("span");
      detailEl.className = "subtitle-state-detail";
      detailEl.textContent = hud.detail;
      pillChildren.push(detailEl);
    }
    pill.replaceChildren(...pillChildren);
  } else {
    pill.hidden = true;
    pill.replaceChildren();
  }

  if (!showCaptions) {
    stack.replaceChildren();
    return;
  }

  const nodes = payload.captions.map((item) => createCaptionCard(item, payload.dualLine));
  stack.replaceChildren(...nodes);
}

export function getSubtitlesDebugSnapshot(): SubtitlesDebugSnapshot {
  const hud = resolveSubtitleCharacterHud(latestPayload);
  return {
    visible: latestPayload.visible || (hud.active && hud.forceOverlayVisible),
    mode: latestPayload.mode,
    dualLine: latestPayload.dualLine,
    state: latestPayload.state,
    micMuted: latestPayload.micMuted,
    avatarVisible: hud.avatarVisible,
    characterHud: hud,
    captionCount: latestPayload.captions.length,
    renderedLines: latestPayload.captions.map((c) => ({
      id: c.id,
      speaker: c.speaker,
      speakerLabel: c.speakerLabel,
      text: c.text,
      originalText: c.originalText,
      language: c.language,
      translated: c.translated,
      isFinal: c.isFinal,
    })),
    updatedAtMs: latestPayload.updatedAtMs,
  };
}

if (typeof window !== "undefined") {
  window.subtitlesDebug = getSubtitlesDebugSnapshot;
  const bridge = window.aichanSubtitles;
  if (bridge) {
    bridge.onUpdate((payload) => {
      renderSubtitlesOverlay(payload);
    });
    void bridge
      .ready()
      .then((initial) => renderSubtitlesOverlay(initial))
      .catch(() => undefined);
  }
}
