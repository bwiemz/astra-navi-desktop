import "./subtitles.css";
import type {
  CharacterState,
  CharacterVoiceCue,
  CharacterVoiceProsody,
} from "../../core/characterState.ts";
import {
  resolveSubtitleCharacterHud,
  subtitleHudWords,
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

interface CaptionCard {
  readonly root: HTMLElement;
  update(item: SubtitleCaptionItem, showDualLine: boolean, above: string): void;
}

const languages =
  typeof Intl.DisplayNames === "function"
    ? new Intl.DisplayNames(["en"], { type: "language", fallback: "none" })
    : null;

function languageName(code: string): string {
  try {
    return languages?.of(code) ?? code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

const setText = (el: HTMLElement, words: string): void => {
  if (el.textContent !== words) el.textContent = words;
};

/** Who speaks, and from which language it was translated. */
function captionAbout(item: SubtitleCaptionItem): string {
  const from = item.translated && item.language && item.language !== "en" ? item.language : "";
  return [item.speakerLabel, from && `from ${languageName(from)}`].filter(Boolean).join(", ");
}

/**
 * One caption. It keeps its element while its words still change, so that a line grows in place
 * instead of blinking, and a screen reader reads it once, when it is final.
 */
function createCaptionCard(): CaptionCard {
  const root = document.createElement("div");
  const meta = document.createElement("p");
  meta.className = "subtitle-meta";
  const original = document.createElement("p");
  original.className = "subtitle-original";
  const primary = document.createElement("p");
  primary.className = "subtitle-primary";
  root.replaceChildren(meta, original, primary);
  return {
    root,
    update(item, showDualLine, above) {
      root.className = `subtitle-card${item.isFinal ? "" : " interim"}${item.speaker === "media" ? "" : ` speaker-${item.speaker}`}`;
      root.dataset["captionId"] = String(item.id);
      root.dataset["speaker"] = item.speaker;
      root.dataset["final"] = item.isFinal ? "true" : "false";
      root.setAttribute("aria-busy", item.isFinal ? "false" : "true");
      // Said once: the caption right above says the same of the same speaker.
      const about = captionAbout(item);
      setText(meta, about);
      meta.hidden = about === "" || about === above;
      const source = showDualLine ? (item.originalText ?? "") : "";
      setText(original, source);
      if (item.language) original.setAttribute("lang", item.language);
      original.hidden = source === "";
      setText(primary, item.text);
    },
  };
}

/** Every caption brings her state along: words that stay the same are not read out again. */
function drawPill(pill: HTMLElement, parts: readonly (readonly [cls: string, words: string])[]): void {
  const shown = Array.from(pill.children, (part) => part.textContent ?? "");
  if (shown.length === parts.length && parts.every(([, words], at) => shown[at] === words)) return;
  pill.replaceChildren(
    ...parts.map(([cls, words]) => {
      const part = document.createElement("span");
      part.className = cls;
      part.textContent = words;
      return part;
    }),
  );
}

let shownCards = new Map<number, CaptionCard>();

function drawCaptions(stack: HTMLElement, items: readonly SubtitleCaptionItem[], dual: boolean): void {
  const next = new Map(items.map((item) => [item.id, shownCards.get(item.id) ?? createCaptionCard()]));
  const same = next.size === shownCards.size && [...next.keys()].every((id) => shownCards.has(id));
  shownCards = next;
  items.forEach((item, at) => {
    const before = items[at - 1];
    next.get(item.id)?.update(item, dual, before ? captionAbout(before) : "");
  });
  const cards = [...next.values()].map((card) => card.root);
  if (!same || stack.childElementCount !== next.size) stack.replaceChildren(...cards);
  // At a large text size not all of them fit: an older one is left out whole, never cut in two.
  const newest = cards.pop();
  if (!newest || cards.length === 0) return;
  delete newest.dataset["noRoom"];
  for (const card of cards) {
    if (card.getBoundingClientRect().top < 0) card.dataset["noRoom"] = "true";
    else delete card.dataset["noRoom"];
  }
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

    const { label, words } = subtitleHudWords(hud);
    drawPill(pill, [
      ["subtitle-state-badge", label],
      ["subtitle-state-text", words],
      ...(hud.detail && !hud.text.includes(hud.detail)
        ? ([["subtitle-state-detail", hud.detail]] as const)
        : []),
    ]);
  } else {
    pill.hidden = true;
    drawPill(pill, []);
  }

  drawCaptions(stack, showCaptions ? payload.captions : [], payload.dualLine);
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
