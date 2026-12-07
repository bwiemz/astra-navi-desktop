import "./subtitles.css";
import type {
  LiveSubtitlesMode,
  LiveSubtitlesOverlayPayload,
  LiveSubtitlesState,
  SubtitleCaptionItem,
} from "../../shared/liveSubtitles.ts";
import type { SubtitlesOverlayBridge } from "../../preload/subtitles.ts";

declare global {
  interface Window {
    aichanSubtitles?: SubtitlesOverlayBridge;
    subtitlesDebug?: () => SubtitlesDebugSnapshot;
  }
}

export interface SubtitlesDebugSnapshot {
  visible: boolean;
  mode: LiveSubtitlesMode;
  dualLine: boolean;
  state: LiveSubtitlesState;
  micMuted: boolean;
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
};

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
 * Renders live subtitle captions safely using DOM `textContent` properties only
 * (zero raw HTML parsing sinks).
 */
export function renderSubtitlesOverlay(payload: LiveSubtitlesOverlayPayload): void {
  latestPayload = {
    ...payload,
    captions: payload.captions.map((c) => ({ ...c })),
  };
  if (typeof document === "undefined") return;
  const stage = document.getElementById("subtitles-stage");
  const stack = document.getElementById("subtitles-stack");
  if (!stage || !stack) return;

  const hasCaptions = payload.visible && payload.captions.length > 0;
  stage.dataset["visible"] = payload.visible ? "true" : "false";
  stage.dataset["hasCaptions"] = hasCaptions ? "true" : "false";
  stage.dataset["mode"] = payload.mode;
  stage.dataset["state"] = payload.state;

  if (!hasCaptions) {
    stack.replaceChildren();
    return;
  }

  const nodes = payload.captions.map((item) => createCaptionCard(item, payload.dualLine));
  stack.replaceChildren(...nodes);
}

export function getSubtitlesDebugSnapshot(): SubtitlesDebugSnapshot {
  return {
    visible: latestPayload.visible,
    mode: latestPayload.mode,
    dualLine: latestPayload.dualLine,
    state: latestPayload.state,
    micMuted: latestPayload.micMuted,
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
