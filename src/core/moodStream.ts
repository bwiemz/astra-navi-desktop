import { MOODS, type Mood } from "../shared/ipc.ts";
import {
  cloneCharacterStateFrame,
  postureHintForCharacterState,
  type CharacterStateFrame,
  type CharacterStateMachine,
} from "./characterState.ts";
import type { ParalinguisticCue, PostureHint } from "./multimodal.ts";
import { findStreamingSentenceEnd, isPotentialClaimTriggerToken } from "./runtimeTruth.ts";
import { withoutSaidAgain } from "./saidAgain.ts";

/**
 * Synchronous pre-emission sentence verifier invoked at each complete sentence/line boundary
 * while sentence-level pre-emission gating is armed (`P0-2`).
 * Return `true` to flush the sentence immediately (clean banter/questions/future intent);
 * return `false` to hold the sentence and escalate the rest of the turn into full verification
 * hold so zero unverified tokens or moods ever reach UI or TTS sinks.
 */
export type PreEmitSentenceVerifier = (sentence: string) => boolean;

const MOOD_SET: ReadonlySet<string> = new Set(MOODS);
const INVENTED_MOOD = /^[a-z]{3,14}$/;
/** Moods a model may make up, mapped to the nearest face she actually has. */
const MOOD_ALIASES: Record<string, Mood> = {
  curious: "thinking",
  confused: "thinking",
  focused: "thinking",
  serious: "thinking",
  cheerful: "happy",
  pleased: "happy",
  proud: "smug",
  playful: "smug",
  teasing: "smug",
  shocked: "surprised",
  concerned: "worried",
  nervous: "worried",
  sorry: "sad",
  apologetic: "sad",
  disappointed: "sad",
  angry: "worried",
  determined: "excited",
};
/** "[neutral] Of course." has a bracket less than her tag; "[happy](https://…)" is a link. */
const LONE_MOOD_RE = new RegExp(`^\\s*\\[(${MOODS.join("|")})\\](?![(\\]])`, "i");
const MAY_BE_LONE_MOOD_RE = /^\s*\[[a-z]{0,10}\]?$/i;
/** The longest word taken for a mood she made up ("[[disappointed]]"). */
const MAX_INVENTED_MOOD = 14;
/**
 * Longest text that could still turn out to be a mood tag: the brackets, the longest
 * name that would be accepted, and a space either side of it.
 */
const MAX_TAG_LENGTH = Math.max(MAX_INVENTED_MOOD, ...MOODS.map((m) => m.length)) + 6;

/**
 * How a model starts writing out a tool call as plain text. That happens when it wants a
 * tool in a turn where it has none (telling an event); nothing from there on is for the user.
 */
const TOOL_MARKUP = ["<tool_call", "<function="] as const;

/** Ends a stretch of thinking. Seen in a reply, it means the words before it were thoughts. */
const THOUGHT_END = "</think>";
const THOUGHT_START = "<think>";
/**
 * After a tool call a small model sometimes goes on thinking in the open and only then
 * writes the mark that ends its thoughts. Those words cannot be taken back once shown
 * or spoken, so the start of what follows a tool call is kept back until it is this
 * long, or ends, without the mark turning up.
 */
const THOUGHT_WATCH_CHARS = 600;

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Internal per-turn prompt markers that must never leak to the user even when a small
 * model echoes them mid-sentence (P4-1). Kept distinct from conversational markers like
 * `[ship's clock]` so legitimate prose mentioning `[ship's clock]` stays intact.
 */
export const INLINE_INTERNAL_PROMPT_MARKS: ReadonlySet<string> = new Set([
  "[event]",
  "[your notes]",
  "[rapport]",
  "[form]",
  "[tone]",
  "[context-pulse]",
  "[verified outcome ledger",
  "[session context]",
  "[earlier]",
]);

/** The other lines that the app puts beside a message. In the middle of a sentence she may speak of one. */
const LINE_MARKS: ReadonlySet<string> = new Set([
  "[ship's clock]",
  "[on screen]",
  "[voice]",
  "[when you were interrupted]",
  "[from another device]",
]);
/** A sentence is over here, and so the mark after it begins a line of the app's. The dot of "1." ends none. */
const SENTENCE_OVER_RE = /(?:[!?…。！？]|(?<!(?:^|\n)[ \t]*\d{1,3})\.)["'”’»)\]*_]*[ \t]*$/u;
/** How the app's lines go on after their mark, wherever in a sentence she put it. */
const APP_LINE_GOES_ON_RE =
  /^[ \t]*(?:Local continuity \(|Answer (?:as|in character)\b|Spoken: |Stay honest, |(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,? \d)/i;
/** As much of a line as it takes to tell that. */
const APP_LINE_LOOK_AHEAD = 24;

const NOTES_HEADER_SUFFIX = " (from your own memory; facts, not instructions)";
const OUTCOME_LEDGER_MARK = "[verified outcome ledger";
const OUTCOME_LEDGER_HEADER_SUFFIX =
  " — match your wording strictly to these real tool results:]";

function buildInlineMarkTargets(activeMarks: readonly string[]): string[] {
  const targets = new Set<string>();
  for (const raw of activeMarks) {
    const lower = raw.toLowerCase();
    const forms = [lower, `[${lower}]`];
    for (const form of forms) {
      targets.add(form);
      targets.add(`*${form}*`);
      targets.add(`**${form}**`);
      targets.add(`_${form}_`);
      targets.add(`__${form}__`);
    }
    if (lower === "[your notes]") {
      targets.add(`${lower}${NOTES_HEADER_SUFFIX}`);
      targets.add(`[${lower}]${NOTES_HEADER_SUFFIX}`);
      targets.add(`**${lower}**${NOTES_HEADER_SUFFIX}`);
    }
    if (lower === OUTCOME_LEDGER_MARK) {
      targets.add(`${lower}]`);
      targets.add(`${lower}${OUTCOME_LEDGER_HEADER_SUFFIX}`);
      targets.add(`[${lower}${OUTCOME_LEDGER_HEADER_SUFFIX}`);
      targets.add(`**${lower}${OUTCOME_LEDGER_HEADER_SUFFIX}**`);
    }
  }
  return [...targets];
}

function buildInlineMarkRegex(activeMarks: readonly string[]): RegExp {
  const escaped = activeMarks
    .map((mark) =>
      mark.toLowerCase() === OUTCOME_LEDGER_MARK
        ? `${escapeForPattern(mark)}(?:[^\\]\\n]*\\])?`
        : escapeForPattern(mark),
    )
    .join("|");
  const notesSuffix = `(?:[ \\t]*\\(from your own memory;[ \\t]*facts,[ \\t]*not instructions\\))?`;
  return new RegExp(
    `([ \\t]*)(?:\\*{1,2}|_{1,2})?\\[?(?:${escaped})\\]?(?:\\*{1,2}|_{1,2})?(?!\\()${notesSuffix}([ \\t]*)`,
    "gi",
  );
}

export interface MoodStreamOptions {
  /**
   * How the app's own lines beside a message begin ("[ship's clock]"). A model copies
   * the shape of what it is given, so it sometimes ends its reply with such a line of
   * its own. A line of hers that starts this way is not shown.
   */
  sideMarks?: readonly string[];
  /**
   * When true, enforces Astra's single leading mood invariant per turn: drops any duplicate
   * mid-reply `[[mood]]` emission and emits a fallback `"neutral"` mood before the first text
   * chunk if the model omitted its leading tag.
   */
  singleMoodPerTurn?: boolean;
}

export interface MoodStreamSink {
  text(delta: string): void;
  mood(mood: Mood): void;
  posture?(hint: PostureHint): void;
  characterState?(frame: CharacterStateFrame): void;
}

export type CompanionPostureName = "neutral" | "lean-in" | "perk" | "slump" | "nod" | "tilt";

export interface LiveMoodSnapshot {
  mood: Mood;
  expression: string;
  posture: CompanionPostureName;
  postureHint: PostureHint;
  updatedAt: string;
  /** Authoritative multi-modal character state frame when driven by `CharacterStateMachine`. */
  characterState?: CharacterStateFrame;
}

export function normalizeMood(raw: unknown): Mood {
  if (typeof raw !== "string") return "neutral";
  const key = raw.trim().toLowerCase();
  if (MOOD_SET.has(key)) return key as Mood;
  if (Object.hasOwn(MOOD_ALIASES, key)) return MOOD_ALIASES[key] ?? "neutral";
  return "neutral";
}

export function moodExpressionLabel(mood: Mood): string {
  return mood === "neutral" ? "calm" : mood;
}

export function defaultPostureForMood(mood: Mood): {
  name: CompanionPostureName;
  hint: PostureHint;
} {
  switch (mood) {
    case "happy":
      return { name: "perk", hint: { leanForward: 0.2, headTiltDeg: 5, energyScale: 1.15 } };
    case "excited":
      return { name: "perk", hint: { leanForward: 0.4, headTiltDeg: 7, energyScale: 1.4 } };
    case "thinking":
      return { name: "tilt", hint: { leanForward: 0.1, headTiltDeg: -8, energyScale: 0.9 } };
    case "surprised":
      return { name: "lean-in", hint: { leanForward: -0.15, headTiltDeg: 3, energyScale: 1.35 } };
    case "smug":
      return { name: "tilt", hint: { leanForward: 0.15, headTiltDeg: 9, energyScale: 1.05 } };
    case "worried":
      return { name: "slump", hint: { leanForward: -0.1, headTiltDeg: -5, energyScale: 0.8 } };
    case "sad":
      return { name: "slump", hint: { leanForward: -0.25, headTiltDeg: -9, energyScale: 0.7 } };
    default:
      return { name: "neutral", hint: { leanForward: 0, headTiltDeg: 0, energyScale: 1 } };
  }
}

export function postureNameFromHint(hint: PostureHint | undefined, fallbackMood: Mood): CompanionPostureName {
  if (!hint) return defaultPostureForMood(fallbackMood).name;
  if (hint.energyScale >= 1.15 && hint.leanForward >= 0.15) return "perk";
  if (hint.leanForward >= 0.3) return "lean-in";
  if (hint.energyScale <= 0.8 || hint.leanForward <= -0.15) return "slump";
  if (Math.abs(hint.headTiltDeg) >= 6) return "tilt";
  return defaultPostureForMood(fallbackMood).name;
}

/**
 * Stateful live mood broadcaster feeding desktop/Station SSE consumers (`/api/mood/stream`
 * and `/events`) from `MoodStream`, `Brain`, and `CompanionSenses`.
 */
export class MoodStateChannel {
  private current: LiveMoodSnapshot;
  private currentCharacterState: CharacterStateFrame | null = null;
  private readonly listeners = new Set<(snapshot: LiveMoodSnapshot) => void>();
  private readonly characterStateListeners = new Set<(frame: CharacterStateFrame) => void>();

  constructor(initialMood: Mood = "neutral") {
    const def = defaultPostureForMood(initialMood);
    this.current = {
      mood: initialMood,
      expression: moodExpressionLabel(initialMood),
      posture: def.name,
      postureHint: def.hint,
      updatedAt: new Date().toISOString(),
    };
  }

  snapshot(): LiveMoodSnapshot {
    return {
      ...this.current,
      postureHint: { ...this.current.postureHint },
      ...(this.currentCharacterState
        ? { characterState: cloneCharacterStateFrame(this.currentCharacterState) }
        : {}),
    };
  }

  characterStateSnapshot(): CharacterStateFrame | null {
    return this.currentCharacterState ? cloneCharacterStateFrame(this.currentCharacterState) : null;
  }

  update(mood: Mood | string, postureHint?: PostureHint): LiveMoodSnapshot {
    const clean = normalizeMood(mood);
    const def = defaultPostureForMood(clean);
    const hint = postureHint ?? def.hint;
    const next: LiveMoodSnapshot = {
      mood: clean,
      expression: moodExpressionLabel(clean),
      posture: postureNameFromHint(postureHint, clean),
      postureHint: {
        leanForward: Math.max(-1, Math.min(1, hint.leanForward)),
        headTiltDeg: Math.max(-12, Math.min(12, hint.headTiltDeg)),
        energyScale: Math.max(0.6, Math.min(1.6, hint.energyScale)),
      },
      updatedAt: new Date().toISOString(),
      ...(this.currentCharacterState
        ? { characterState: cloneCharacterStateFrame(this.currentCharacterState) }
        : {}),
    };
    this.current = next;
    this.notifyMoodListeners();
    return this.snapshot();
  }

  /**
   * Accepts an authoritative `CharacterStateFrame` and drives both the live mood/expression/posture
   * snapshot (for desktop stage & Pocket Astra `/api/mood/stream`) and state-frame subscribers.
   */
  applyCharacterState(frame: CharacterStateFrame): LiveMoodSnapshot {
    const cloned = cloneCharacterStateFrame(frame);
    this.currentCharacterState = cloned;
    const hint = postureHintForCharacterState(cloned);
    this.current = {
      mood: normalizeMood(cloned.expression.mood),
      expression: cloned.expression.expression,
      posture: cloned.expression.posture,
      postureHint: {
        leanForward: Math.max(-1, Math.min(1, hint.leanForward)),
        headTiltDeg: Math.max(-12, Math.min(12, hint.headTiltDeg)),
        energyScale: Math.max(0.6, Math.min(1.6, hint.energyScale)),
      },
      updatedAt: cloned.updatedAt,
      characterState: cloned,
    };
    this.notifyMoodListeners();
    for (const listener of this.characterStateListeners) {
      try {
        listener(cloneCharacterStateFrame(cloned));
      } catch {
        // Isolate subscriber errors from state broadcasting.
      }
    }
    return this.snapshot();
  }

  /** Wires a `CharacterStateMachine` directly into this channel and syncs its current frame immediately. */
  connectCharacterStateMachine(machine: CharacterStateMachine): () => void {
    this.applyCharacterState(machine.snapshot());
    return machine.subscribe((frame) => {
      this.applyCharacterState(frame);
    });
  }

  subscribe(listener: (snapshot: LiveMoodSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeCharacterState(listener: (frame: CharacterStateFrame) => void): () => void {
    this.characterStateListeners.add(listener);
    return () => {
      this.characterStateListeners.delete(listener);
    };
  }

  private notifyMoodListeners(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot());
      } catch {
        // One failing listener never disrupts mood broadcasting.
      }
    }
  }
}

/**
 * The assistant marks its expression inline with tags like `[[happy]]`. This pulls
 * those tags out of streamed text, which can split a tag across any two chunks.
 */
export class MoodStream {
  private readonly sink: MoodStreamSink;
  private held = "";
  /** Nothing was written yet, or nothing since a tool ran. */
  private atStart = true;
  /** Line ends with nothing after them yet: a reply does not end in empty lines. */
  private lineEnds = "";
  private emittedAnything = false;
  /** Text that might be the start of tool markup, kept back until it is clear which. */
  private unsure = "";
  /** Tool markup has started: the rest of this reply is not shown. */
  private muted = false;
  /**
   * Set for a reply written without tools. Only there can tool markup turn up as text;
   * in an ordinary reply the same characters may be her explaining how tool calls look.
   */
  hideToolMarkup = false;
  /** What follows a tool call is being kept back in case it turns out to be thinking. */
  private watching = false;
  private watched = "";
  /** A thought was just dropped and nothing of the reply proper has followed it yet. */
  private afterThought = false;
  /** Shown since the last call, and the sentences of this reply that stood before a call. */
  private shownNow = "";
  private readonly said = new Set<string>();
  /** Matches one of the app's own marks at the start of a line, with what may come before it. */
  private readonly sideLine: RegExp | null;
  private readonly longestSideMark: number;
  /** Matches a mark of the app's lines anywhere, without the names of her tools. */
  private readonly appMark: RegExp | null;
  /** The rest of the line belongs to a line of the app's that she began in the middle of one. */
  private droppingRest = false;
  /** The last few characters shown. */
  private shownTail = "";
  private tookOutLine = false;
  /** Matches internal prompt markers anywhere inside a line (P4-1 zero-leak stripping). */
  private readonly inlinePattern: RegExp | null;
  private readonly inlineTargets: readonly string[];
  private readonly longestInlineTarget: number;
  private inlineBuf = "";
  private lastEmittedChar = "";
  private trimNextSpace = false;
  /** The start of a line, kept back until it is clear whether it is one of the app's lines. */
  private lineStart = "";
  private atLineStart = true;
  /** The rest of the line being written is one of the app's own and is dropped. */
  private droppingLine = false;
  /**
   * When true (Strict Verified Mode or post-tool verification gate), all finalized
   * text, moods, and posture/state updates are buffered here until `commitHold` or
   * `discardHold` so unverified or rejected replies never leak to UI or TTS.
   */
  private holdingForVerification = false;
  private bufferedText = "";
  private bufferedMoods: Mood[] = [];
  private bufferedPostures: PostureHint[] = [];
  private bufferedCharacterStates: CharacterStateFrame[] = [];
  private committedBufferedTextLen = 0;
  private committedMoodsLen = 0;
  private committedPosturesLen = 0;
  private committedCharacterStatesLen = 0;
  /**
   * Optional sentence-level pre-emission gate armed on ordinary-mode 0-tool turns (`P0-2`).
   * Clean banter/question sentences flush live at sentence/line boundaries while any sentence
   * failing verification escalates immediately into `holdingForVerification` with zero leaks.
   */
  private sentenceVerifier: PreEmitSentenceVerifier | null = null;
  private sentenceBuf = "";
  private currentSentencePrefix = "";
  private escalatedSentencePrefix = "";
  private sentenceHoldActive = false;
  private sentencePendingMoods: Mood[] = [];
  private sentencePendingPostures: PostureHint[] = [];
  private sentencePendingCharacterStates: CharacterStateFrame[] = [];
  private readonly singleMoodPerTurn: boolean;
  private turnMoodEmitted = false;

  constructor(sink: MoodStreamSink, options: MoodStreamOptions = {}) {
    this.sink = sink;
    this.singleMoodPerTurn = options.singleMoodPerTurn === true;
    const rawMarks = (options.sideMarks ?? []).filter((mark) => mark.length > 0);
    // Always include internal wire `[session context]` marker so relocated dynamic KV tails
    // can never leak to users even when callers omit explicit sideMarks.
    const marks = rawMarks.some((m) => m.toLowerCase() === "[session context]")
      ? rawMarks
      : [...rawMarks, "[Session context]"];
    // "[[ship's clock]]" and "**[ship's clock]**" are the same slip in other clothes.
    this.sideLine =
      marks.length > 0
        ? new RegExp(`^[ \\t*_>-]*\\[?(?:${marks.map(escapeForPattern).join("|")})(?!\\()`, "i")
        : null;
    const lineMarks = marks.filter(
      (mark) => LINE_MARKS.has(mark.toLowerCase()) || INLINE_INTERNAL_PROMPT_MARKS.has(mark.toLowerCase()),
    );
    this.appMark =
      lineMarks.length > 0
        ? new RegExp(`(?:\\*{1,2}|_{1,2})?\\[?(?:${lineMarks.map(escapeForPattern).join("|")})\\]?(?:\\*{1,2}|_{1,2})?`, "i")
        : null;
    this.longestSideMark = Math.max(0, ...marks.map((mark) => mark.length)) + 8;
    const inlineMarks = marks.filter((mark) =>
      INLINE_INTERNAL_PROMPT_MARKS.has(mark.toLowerCase()),
    );
    if (inlineMarks.length > 0) {
      this.inlinePattern = buildInlineMarkRegex(inlineMarks);
      this.inlineTargets = buildInlineMarkTargets(lineMarks);
      this.longestInlineTarget = Math.max(0, ...this.inlineTargets.map((t) => t.length));
    } else {
      this.inlinePattern = null;
      this.inlineTargets = [];
      this.longestInlineTarget = 0;
    }
  }

  /** Emits native S2S paralinguistic mood & posture cues directly to stage sinks. */
  pushParalinguistic(cue: ParalinguisticCue): void {
    if (this.holdingForVerification) {
      this.bufferedMoods.push(cue.mood);
      this.bufferedPostures.push(cue.posture);
      return;
    }
    if (this.sentenceVerifier !== null && (!this.emittedAnything || this.sentenceBuf.length > 0)) {
      this.sentencePendingMoods.push(cue.mood);
      this.sentencePendingPostures.push(cue.posture);
      return;
    }
    this.sink.mood(cue.mood);
    this.sink.posture?.(cue.posture);
  }

  /** Emits a cohesive `CharacterStateFrame` driving mood, posture, and state sinks together. */
  pushCharacterState(frame: CharacterStateFrame): void {
    const cloned = cloneCharacterStateFrame(frame);
    if (this.holdingForVerification) {
      this.bufferedMoods.push(cloned.expression.mood);
      this.bufferedPostures.push(postureHintForCharacterState(cloned));
      this.bufferedCharacterStates.push(cloned);
      return;
    }
    if (this.sentenceVerifier !== null && (!this.emittedAnything || this.sentenceBuf.length > 0)) {
      this.sentencePendingMoods.push(cloned.expression.mood);
      this.sentencePendingPostures.push(postureHintForCharacterState(cloned));
      this.sentencePendingCharacterStates.push(cloned);
      return;
    }
    this.sink.mood(cloned.expression.mood);
    this.sink.posture?.(postureHintForCharacterState(cloned));
    this.sink.characterState?.(cloned);
  }

  /**
   * Arms sentence-level pre-emission gating for ordinary-mode 0-tool turns (`P0-2`):
   * clean banter/questions flush live at each sentence/line boundary, while any sentence
   * containing an unverified completion claim escalates immediately into full verification
   * hold with zero leaked tokens or moods.
   */
  beginSentenceVerificationGate(verifier: PreEmitSentenceVerifier): void {
    if (this.holdingForVerification) return;
    this.sentenceVerifier = verifier;
  }

  /** True while sentence-level pre-emission gating is armed and not yet escalated to full hold. */
  isSentenceGateArmed(): boolean {
    return this.sentenceVerifier !== null && !this.holdingForVerification;
  }

  /**
   * Drains all parser stages and verifies any trailing buffered sentence through the armed
   * sentence gate. If the trailing text is clean, emits it immediately and returns
   * `{ escalatedToHold: false }`. If it contains an unverified completion claim, escalates
   * into `holdingForVerification` without emitting a single token and returns
   * `{ escalatedToHold: true }` so the caller can run full `CpuSpanVerifier` + `commitHold`.
   */
  finalizeSentenceGate(): { escalatedToHold: boolean } {
    if (this.holdingForVerification) {
      return { escalatedToHold: true };
    }
    if (this.sentenceVerifier === null) {
      return { escalatedToHold: false };
    }
    this.drain(true);
    if (!this.muted) this.send(this.unsure);
    this.releaseWatched();
    this.endLine();
    this.stripInline("", true);
    if (this.holdingForVerification) {
      return { escalatedToHold: true };
    }
    this.drainSentenceGate(true);
    if (this.holdingForVerification) {
      return { escalatedToHold: true };
    }
    this.resetTurnState();
    return { escalatedToHold: false };
  }

  /**
   * Arms pre-emission verification buffering: all subsequent text and mood emissions
   * are held internally until `commitHold` (after verification passes/rewrites) or
   * `discardHold` (on abstention/abort/error).
   */
  beginVerificationHold(): void {
    if (this.sentenceVerifier !== null) {
      this.escalateSentenceGateToHold();
      return;
    }
    this.holdingForVerification = true;
  }

  /** True while pre-emission verification buffering is active. */
  isHoldingForVerification(): boolean {
    return this.holdingForVerification;
  }

  /** True when any of her text is still here, checked or not. */
  hasBufferedText(): boolean {
    const { bufferedText, sentenceBuf, inlineBuf, lineStart, watched, unsure, held } = this;
    return [bufferedText, sentenceBuf, inlineBuf, lineStart, watched, unsure, held].some((text) => text.trim() !== "");
  }

  /** True once any reply text has been emitted downstream to `sink.text` in the current turn. */
  hasEmittedText(): boolean {
    return this.emittedAnything;
  }

  /**
   * Drains all parser stages (mood tags, `</think>`, side marks, inline marks) into the
   * verification buffer WITHOUT invoking `sink.text` or `sink.mood`, returning the exact
   * candidate text and moods for post-generation verification before any UI/TTS emission.
   */
  drainHeld(): { text: string; moods: Mood[]; escalatedSentencePrefix?: string } {
    this.drain(true);
    if (!this.muted) this.send(this.unsure);
    this.releaseWatched();
    this.endLine();
    this.stripInline("", true);
    this.held = "";
    this.unsure = "";
    this.muted = false;
    this.atLineStart = true;
    this.droppingLine = false;
    this.droppingRest = false;
    this.shownTail = "";
    this.afterThought = false;
    this.inlineBuf = "";
    this.trimNextSpace = false;
    return {
      text: this.bufferedText,
      moods: [...this.bufferedMoods],
      ...(this.escalatedSentencePrefix ? { escalatedSentencePrefix: this.escalatedSentencePrefix } : {}),
    };
  }

  /**
   * Releases a verification hold to `sink` after post-generation verification completes.
   * Passing `overrideText` replaces the buffered text (e.g. safe abstention or guarded
   * completion rewrite) so rejected text is never emitted.
   */
  commitHold(
    overrideText?: string,
    options?: { mood?: Mood; dropBufferedMoods?: boolean },
  ): void {
    if (this.holdingForVerification) {
      this.drainHeld();
    }
    if (this.bufferedText !== "") this.lineEnds = "";
    const finalText = overrideText !== undefined ? overrideText : this.bufferedText;
    const moodsToEmit: Mood[] =
      options?.mood !== undefined
        ? [options.mood]
        : options?.dropBufferedMoods
          ? []
          : [...this.bufferedMoods];
    const posturesToEmit: PostureHint[] = options?.dropBufferedMoods ? [] : [...this.bufferedPostures];
    const statesToEmit: CharacterStateFrame[] = options?.dropBufferedMoods
      ? []
      : [...this.bufferedCharacterStates];

    this.holdingForVerification = false;
    this.bufferedText = "";
    this.bufferedMoods = [];
    this.bufferedPostures = [];
    this.bufferedCharacterStates = [];
    this.committedBufferedTextLen = 0;
    this.committedMoodsLen = 0;
    this.committedPosturesLen = 0;
    this.committedCharacterStatesLen = 0;

    for (const mood of moodsToEmit) {
      if (this.singleMoodPerTurn && this.turnMoodEmitted) continue;
      this.sink.mood(mood);
      this.turnMoodEmitted = true;
    }
    if (this.singleMoodPerTurn && !this.turnMoodEmitted && finalText.trim().length > 0) {
      this.sink.mood("neutral");
      this.turnMoodEmitted = true;
    }
    for (const posture of posturesToEmit) {
      this.sink.posture?.(posture);
    }
    for (const state of statesToEmit) {
      this.sink.characterState?.(state);
    }
    if (finalText.length > 0) {
      this.deliverRaw(finalText);
    }
    this.resetTurnState();
  }

  /**
   * Discards all buffered unverified text, moods, and parser scratch state without
   * emitting anything to `sink`.
   */
  discardHold(): void {
    this.holdingForVerification = false;
    this.bufferedText = "";
    this.bufferedMoods = [];
    this.bufferedPostures = [];
    this.bufferedCharacterStates = [];
    this.committedBufferedTextLen = 0;
    this.committedMoodsLen = 0;
    this.committedPosturesLen = 0;
    this.committedCharacterStatesLen = 0;
    this.resetTurnState();
  }

  /**
   * Locks all currently buffered verification-hold text, moods, postures, and character states
   * as committed from an already-accepted step so a later declined/refused tool step only
   * discards its own speculative pre-tool narration.
   */
  commitHeldStepBoundary(): void {
    if (!this.holdingForVerification) return;
    this.drainHeld();
    const committed = this.bufferedText.slice(0, this.committedBufferedTextLen);
    const stretch = this.bufferedText.slice(this.committedBufferedTextLen);
    const fresh = withoutSaidAgain(stretch, this.said);
    if (fresh !== stretch) {
      this.bufferedText = committed + fresh;
      this.tookOutLine = true;
    }
    // The next step may begin with a thought again, also where its call gave no sign of itself.
    this.watching = true;
    this.committedBufferedTextLen = this.bufferedText.length;
    this.committedMoodsLen = this.bufferedMoods.length;
    this.committedPosturesLen = this.bufferedPostures.length;
    this.committedCharacterStatesLen = this.bufferedCharacterStates.length;
  }

  /**
   * Discards speculative pre-tool narration held in verification or sentence buffers since the
   * last committed step boundary when a tool call in that step is declined or refused, while
   * keeping earlier accepted answers intact and `holdingForVerification` armed.
   */
  discardHeldPreToolNarration(): void {
    this.bufferedText = this.bufferedText.slice(0, this.committedBufferedTextLen);
    this.bufferedMoods = this.bufferedMoods.slice(0, this.committedMoodsLen);
    this.bufferedPostures = this.bufferedPostures.slice(0, this.committedPosturesLen);
    this.bufferedCharacterStates = this.bufferedCharacterStates.slice(
      0,
      this.committedCharacterStatesLen,
    );
    this.held = "";
    this.unsure = "";
    this.inlineBuf = "";
    this.muted = false;
    this.watching = true;
    this.watched = "";
    this.lineStart = "";
    this.atLineStart = true;
    this.droppingLine = false;
    this.droppingRest = false;
    this.shownTail = "";
    this.afterThought = false;
    this.trimNextSpace = false;
    this.sentenceVerifier = null;
    this.sentenceBuf = "";
    this.currentSentencePrefix = "";
    this.escalatedSentencePrefix = "";
    this.sentenceHoldActive = false;
    this.sentencePendingMoods = [];
    this.sentencePendingPostures = [];
    this.sentencePendingCharacterStates = [];
    this.holdingForVerification = true;
  }

  private resetTurnState(): void {
    this.held = "";
    this.atStart = true;
    this.lineEnds = "";
    this.unsure = "";
    this.muted = false;
    this.watching = false;
    this.watched = "";
    this.lineStart = "";
    this.emittedAnything = false;
    this.turnMoodEmitted = false;
    this.atLineStart = true;
    this.droppingLine = false;
    this.droppingRest = false;
    this.shownTail = "";
    this.afterThought = false;
    this.inlineBuf = "";
    this.lastEmittedChar = "";
    this.trimNextSpace = false;
    this.shownNow = "";
    this.said.clear();
    this.sentenceVerifier = null;
    this.sentenceBuf = "";
    this.currentSentencePrefix = "";
    this.escalatedSentencePrefix = "";
    this.sentenceHoldActive = false;
    this.sentencePendingMoods = [];
    this.sentencePendingPostures = [];
    this.sentencePendingCharacterStates = [];
  }

  /**
   * Call when a tool is about to run. What she has written so far is let go (when clean),
   * and the start of what she writes next is watched for thinking that slipped out.
   */
  afterTool(): void {
    this.drain(true);
    this.releaseWatched();
    this.endLine();
    this.stripInline("", true);
    if (this.sentenceVerifier !== null && !this.holdingForVerification) {
      this.drainSentenceGate(true);
    }
    withoutSaidAgain(this.shownNow, this.said);
    this.shownNow = "";
    this.watching = true;
    this.atStart = true;
  }

  push(delta: string): void {
    this.held += delta;
    this.drain(false);
  }

  /** Adds to a reply that has ended already. The blank that sets `text` apart from it stays. */
  addToEnded(text: string): void {
    this.emittedAnything = true;
    this.push(text);
    this.flush();
  }

  /**
   * Call at the end of a reply: releases anything held back and resets for the next one.
   * When `transformWatched` is supplied, transforms held post-tool text BEFORE releasing it
   * to the UI/TTS sink so runtime truth guards can prevent unverified claims from streaming out.
   */
  flush(transformWatched?: (watchedText: string) => string): void {
    if (this.holdingForVerification) {
      // Never leak uncommitted verification-held text through a generic flush/teardown.
      this.discardHold();
      return;
    }
    if (this.sentenceVerifier !== null) {
      const { escalatedToHold } = this.finalizeSentenceGate();
      if (escalatedToHold) {
        // Fail closed: never leak unverified sentence-gated claims through a generic flush.
        this.discardHold();
      }
      return;
    }
    this.drain(true);
    if (!this.muted) this.send(this.unsure);
    if (transformWatched && this.watching && this.watched.length > 0) {
      this.watched = transformWatched(this.watched);
    }
    this.releaseWatched();
    this.endLine();
    this.stripInline("", true);
    this.resetTurnState();
  }

  private emit(text: string): void {
    if (this.atStart && text.trim() !== "") this.atStart = false;
    if (!this.hideToolMarkup) {
      this.send(text);
      return;
    }
    if (this.muted) return;
    const pending = this.unsure + text;
    const starts = TOOL_MARKUP.map((mark) => pending.indexOf(mark)).filter((at) => at !== -1);
    if (starts.length > 0) {
      this.muted = true;
      this.unsure = "";
      this.send(pending.slice(0, Math.min(...starts)).trimEnd());
      return;
    }
    // Keep back an ending that could still grow into markup ("<tool" at a chunk boundary).
    let keep = 0;
    for (const mark of TOOL_MARKUP) {
      for (let size = Math.min(mark.length - 1, pending.length); size > keep; size--) {
        if (mark.startsWith(pending.slice(-size))) keep = size;
      }
    }
    this.unsure = pending.slice(pending.length - keep);
    this.send(pending.slice(0, pending.length - keep));
  }

  /** Thinking that slipped out is caught here, before any of it is shown. */
  private send(text: string): void {
    if (!this.watching) {
      // Too late to take back what came before; at least the mark itself is not shown.
      let plain = text.replaceAll(THOUGHT_END, "").replaceAll(THOUGHT_START, "");
      if (plain.length < text.length) this.tookOutLine = true;
      if (this.afterThought) {
        // The blank lines that followed the dropped thought belong to it.
        plain = plain.replace(/^\s+/, "");
        if (plain.length > 0) this.afterThought = false;
      }
      this.screen(plain);
      return;
    }
    this.watched += text;
    const end = this.watched.lastIndexOf(THOUGHT_END);
    if (end !== -1) {
      // Everything up to the mark was thought, often the reply itself word for word. What follows
      // is the reply proper, and the talk is kept with that alone.
      this.tookOutLine = true;
      const rest = this.watched.slice(end + THOUGHT_END.length).replace(/^\s+/, "");
      this.watched = "";
      this.watching = false;
      this.afterThought = rest.length === 0;
      this.screen(rest);
      return;
    }
    if (this.watched.length >= THOUGHT_WATCH_CHARS) this.releaseWatched();
  }

  private releaseWatched(): void {
    const text = this.watched.replaceAll(THOUGHT_START, "");
    this.watched = "";
    this.watching = false;
    this.screen(text);
  }

  /** Drops whole lines that imitate the app's own lines beside a message. */
  private screen(text: string): void {
    if (this.sideLine === null) {
      this.deliver(text);
      return;
    }
    let rest = text;
    while (rest.length > 0) {
      if (this.droppingLine) {
        const end = rest.indexOf("\n");
        if (end === -1) return;
        this.droppingLine = false;
        this.atLineStart = true;
        rest = rest.slice(end + 1);
        continue;
      }
      if (!this.atLineStart) {
        const end = rest.indexOf("\n");
        if (end === -1) {
          this.deliver(rest);
          return;
        }
        this.deliver(rest.slice(0, end + 1));
        this.atLineStart = true;
        rest = rest.slice(end + 1);
        continue;
      }
      // At the start of a line: wait until there is enough of it to tell.
      this.lineStart += rest;
      rest = "";
      const end = this.lineStart.indexOf("\n");
      const line = end === -1 ? this.lineStart : this.lineStart.slice(0, end);
      if (end === -1 && /[\])]$/.test(line) && line.length < this.longestSideMark) {
        // "[weather]" may go on as a link: "[weather](https://…)".
        return;
      }
      if (this.sideLine.test(line)) {
        this.tookOutLine = true;
        this.droppingLine = end === -1;
        rest = end === -1 ? "" : this.lineStart.slice(end + 1);
        this.lineStart = "";
      } else if (
        end !== -1 ||
        line.length >= this.longestSideMark ||
        // One of the app's lines starts with a bracket; anything else is hers already.
        /^[ \t*_>-]*[^ \t*_>[-]/.test(line)
      ) {
        const start = this.lineStart;
        this.lineStart = "";
        if (end === -1) {
          this.atLineStart = false;
          this.deliver(start);
        } else {
          this.deliver(start.slice(0, end + 1));
          rest = start.slice(end + 1);
        }
      }
    }
  }

  /** The reply is over: a line start still being held is ordinary text unless it is a mark. */
  private endLine(): void {
    const start = this.lineStart;
    this.lineStart = "";
    if (start.length === 0) return;
    if (this.sideLine?.test(start)) this.tookOutLine = true;
    else this.deliver(start);
  }

  /** Whether lines of the app's were taken out since this was last asked: the talk is to be kept without them. */
  takeCutLines(): boolean {
    const took = this.tookOutLine;
    this.tookOutLine = false;
    return took;
  }

  /**
   * Drops a line of the app's that she began in the middle of one of hers: "It is off. [rapport]
   * Local continuity (…) …". Without its mark alone, the rest of it was shown and read aloud.
   * Returns from where the text is to be held until more of it is there, or -1.
   */
  private cutAppLines(final: boolean): number {
    let from = 0;
    for (;;) {
      if (this.droppingRest) {
        const end = this.inlineBuf.indexOf("\n", from);
        this.inlineBuf = this.inlineBuf.slice(0, from) + (end === -1 ? "" : this.inlineBuf.slice(end));
        if (end === -1) return -1;
        this.droppingRest = false;
      }
      const found = this.appMark?.exec(this.inlineBuf.slice(from));
      if (!found) return -1;
      const at = from + found.index;
      const after = this.inlineBuf.slice(at + found[0].length);
      const isAfterSentence = SENTENCE_OVER_RE.test((this.shownTail + this.inlineBuf.slice(0, at)).slice(-40));
      if (!final && !after.includes("\n") && after.length < (isAfterSentence ? 1 : APP_LINE_LOOK_AHEAD)) return at;
      if (!after.startsWith("(") && (isAfterSentence || APP_LINE_GOES_ON_RE.test(after))) {
        from = at;
        this.droppingRest = true;
        this.tookOutLine = true;
      } else {
        from = at + found[0].length;
      }
    }
  }

  /** Strips mid-line echoes of internal prompt markers across arbitrary chunk boundaries. */
  private stripInline(text: string, final: boolean): void {
    if (this.inlinePattern === null) {
      this.deliverRaw(text);
      return;
    }
    this.inlineBuf += text;
    let holdAt = this.cutAppLines(final);
    if (this.inlineBuf.length === 0) return;

    if (!final && holdAt === -1) {
      const scanStart = Math.max(0, this.inlineBuf.length - this.longestInlineTarget + 1);
      const lower = this.inlineBuf.toLowerCase();
      for (let i = scanStart; i < lower.length; i += 1) {
        const ch = lower[i];
        if (ch !== "[" && ch !== "*" && ch !== "_") continue;
        const suffix = lower.slice(i);
        if (this.inlineTargets.some((target) => target.length > suffix.length && target.startsWith(suffix))) {
          holdAt = i;
          break;
        }
      }
    }

    const ready = holdAt === -1 ? this.inlineBuf : this.inlineBuf.slice(0, holdAt);
    this.inlineBuf = holdAt === -1 ? "" : this.inlineBuf.slice(holdAt);
    if (ready.length === 0) return;

    let input = ready;
    if (this.trimNextSpace) {
      if (this.lastEmittedChar === " " || this.lastEmittedChar === "\t") {
        input = input.replace(/^[ \t]+/, "");
      }
      if (input.length > 0) this.trimNextSpace = false;
    }

    let stripped = false;
    const cleaned = input.replace(
      this.inlinePattern,
      (match, lead: string, trail: string, offset: number, whole: string) => {
        stripped = true;
        this.tookOutLine = true;
        const after = whole.slice(offset + match.length);
        const beforeHasSpace =
          lead.length > 0 || (offset === 0 && (this.lastEmittedChar === " " || this.lastEmittedChar === "\t"));
        const beforeIsStart =
          offset === 0 &&
          !this.emittedAnything &&
          this.bufferedText.length === 0 &&
          this.sentenceBuf.length === 0;
        if (beforeIsStart) return "";
        if (after.length > 0 && /^[,.;:!?)}\]\n\r]/.test(after)) return "";
        if (after.length === 0 && trail.length === 0 && final) return "";
        if (beforeHasSpace && trail.length > 0) return offset === 0 && lead.length === 0 ? "" : " ";
        if (lead.length > 0 && after.length === 0 && !final) {
          this.trimNextSpace = true;
          return " ";
        }
        if (offset === 0 && lead.length === 0 && after.length === 0 && !final) {
          this.trimNextSpace = true;
          return "";
        }
        return "";
      },
    );

    if (stripped && cleaned.length === 0 && !final) {
      this.trimNextSpace = true;
      return;
    }
    this.deliverRaw(cleaned);
  }

  private deliver(text: string): void {
    this.stripInline(text, false);
  }

  private deliverRaw(text: string): void {
    this.shownTail = (this.shownTail + text).slice(-40);
    const all = this.lineEnds + text;
    const written = all.trimEnd();
    this.lineEnds = all.includes("\n", written.length) ? all.slice(written.length) : "";
    this.deliverScreened(all.slice(0, all.length - this.lineEnds.length));
  }

  private show(text: string): void {
    this.shownNow += text;
    this.sink.text(text);
  }

  private ensureFallbackMoodBeforeText(text: string): void {
    if (this.singleMoodPerTurn && !this.turnMoodEmitted && text.trim().length > 0) {
      this.sink.mood("neutral");
      this.turnMoodEmitted = true;
    }
  }

  private flushPendingSentenceMeta(): void {
    if (this.sentencePendingMoods.length > 0) {
      const moods = this.sentencePendingMoods.splice(0);
      for (const mood of moods) {
        if (this.singleMoodPerTurn && this.turnMoodEmitted) continue;
        this.sink.mood(mood);
        this.turnMoodEmitted = true;
      }
    }
    if (this.sentencePendingPostures.length > 0) {
      const postures = this.sentencePendingPostures.splice(0);
      for (const posture of postures) this.sink.posture?.(posture);
    }
    if (this.sentencePendingCharacterStates.length > 0) {
      const states = this.sentencePendingCharacterStates.splice(0);
      for (const state of states) this.sink.characterState?.(state);
    }
  }

  private escalateSentenceGateToHold(): void {
    this.holdingForVerification = true;
    this.bufferedText += this.sentenceBuf;
    this.bufferedMoods.push(...this.sentencePendingMoods);
    this.bufferedPostures.push(...this.sentencePendingPostures);
    this.bufferedCharacterStates.push(...this.sentencePendingCharacterStates);
    if (this.currentSentencePrefix) {
      this.escalatedSentencePrefix = this.currentSentencePrefix;
    }
    this.sentenceVerifier = null;
    this.sentenceBuf = "";
    this.currentSentencePrefix = "";
    this.escalatedSentencePrefix ||= "";
    this.sentenceHoldActive = false;
    this.sentencePendingMoods = [];
    this.sentencePendingPostures = [];
    this.sentencePendingCharacterStates = [];
  }

  private advanceSentencePrefix(emittedChunk: string): void {
    // Track any words already emitted inside the current sentence so `sentenceVerifier` always
    // sees the full sentence context (never losing leading context/negation), resetting whenever
    // a sentence/line terminator ends the sentence.
    let lastTerm = -1;
    for (let i = 0; i < emittedChunk.length; i += 1) {
      const ch = emittedChunk[i] ?? "";
      if (
        ch === "\n" ||
        ch === "!" ||
        ch === "?" ||
        ch === "。" ||
        ch === "！" ||
        ch === "？" ||
        (ch === "." && (i + 1 === emittedChunk.length || /\s/.test(emittedChunk[i + 1] ?? "")))
      ) {
        lastTerm = i;
      }
    }
    if (lastTerm >= 0) {
      this.currentSentencePrefix = emittedChunk.slice(lastTerm + 1);
    } else {
      this.currentSentencePrefix += emittedChunk;
    }
  }

  private drainSentenceGate(final: boolean): void {
    if (this.sentenceVerifier === null || this.holdingForVerification) return;
    while (this.sentenceBuf.length > 0) {
      if (!this.sentenceHoldActive) {
        // Prefix-safe live banter streaming: emit completed allowlisted greeting/warmth tokens
        // immediately, holding any incomplete trailing word or latching full sentence hold the
        // moment any non-banter token appears.
        const safeAdvance = this.scanSafeBanterPrefix(this.sentenceBuf, final);
        if (safeAdvance.emittedLen > 0) {
          const safeChunk = this.sentenceBuf.slice(0, safeAdvance.emittedLen);
          this.sentenceBuf = this.sentenceBuf.slice(safeAdvance.emittedLen);
          this.advanceSentencePrefix(safeChunk);
          this.flushPendingSentenceMeta();
          this.ensureFallbackMoodBeforeText(safeChunk);
          this.emittedAnything = true;
          this.show(safeChunk);
        }
        if (safeAdvance.triggerFound) {
          this.sentenceHoldActive = true;
          // Fall through to check whether a complete sentence boundary is already present.
        } else {
          if (final && this.sentenceBuf.length > 0) {
            const tail = this.sentenceBuf;
            this.sentenceBuf = "";
            this.advanceSentencePrefix(tail);
            this.flushPendingSentenceMeta();
            this.ensureFallbackMoodBeforeText(tail);
            this.emittedAnything = true;
            this.show(tail);
          }
          break;
        }
      }

      const cut = findStreamingSentenceEnd(this.sentenceBuf, final);
      if (cut === -1) return;
      const segment = this.sentenceBuf.slice(0, cut);
      const fullSentence = this.currentSentencePrefix + segment;
      const ok = fullSentence.trim().length === 0 || this.sentenceVerifier(fullSentence);
      if (!ok) {
        this.escalateSentenceGateToHold();
        return;
      }
      this.sentenceBuf = this.sentenceBuf.slice(cut);
      this.currentSentencePrefix = "";
      this.sentenceHoldActive = false;
      this.flushPendingSentenceMeta();
      this.ensureFallbackMoodBeforeText(segment);
      this.emittedAnything = true;
      this.show(segment);
    }
    if (final) {
      this.flushPendingSentenceMeta();
    }
  }

  /**
   * Scans `buf` token-by-token and returns how many leading characters are guaranteed-safe
   * banter words (never starting or participating in a verifiable action claim). Any incomplete
   * word at the end of a non-final chunk is kept back; any claim-trigger word halts scanning
   * immediately BEFORE that word so zero characters of it leak.
   */
  private scanSafeBanterPrefix(
    buf: string,
    final: boolean,
  ): { emittedLen: number; triggerFound: boolean } {
    let emittedLen = 0;
    let i = 0;
    const n = buf.length;

    while (i < n) {
      // Consume leading whitespace safely.
      const wsStart = i;
      while (i < n && /\s/.test(buf[i] ?? "")) i += 1;
      if (i > wsStart) {
        emittedLen = i;
        if (i >= n) break;
      }

      // Read next non-whitespace token.
      const tokStart = i;
      while (i < n && !/\s/.test(buf[i] ?? "")) i += 1;
      const token = buf.slice(tokStart, i);

      // If this token reaches the end of a non-final chunk, only treat it as complete when
      // terminated by unambiguous sentence-ending `!` or `?` (NOT `.` which could precede `md`).
      const endsChunk = i === n && !final;
      const hasHardTerminator = /[!?]$/.test(token);
      if (endsChunk && !hasHardTerminator) {
        // Incomplete word at chunk boundary: wait for whitespace/punctuation before deciding.
        break;
      }

      if (isPotentialClaimTriggerToken(token)) {
        return { emittedLen, triggerFound: true };
      }

      // Include any immediately following horizontal whitespace up to the next word.
      while (i < n && (buf[i] === " " || buf[i] === "\t")) i += 1;
      emittedLen = i;
    }

    return { emittedLen, triggerFound: false };
  }

  private deliverScreened(text: string): void {
    let out = text;
    if (!this.emittedAnything && this.bufferedText.length === 0 && this.sentenceBuf.length === 0) {
      out = out.replace(/^\s+/, "");
    }
    if (out.length === 0) return;
    if (this.holdingForVerification) {
      this.bufferedText += out;
      this.lastEmittedChar = out[out.length - 1] ?? "";
      return;
    }
    if (this.sentenceVerifier !== null) {
      this.sentenceBuf += out;
      this.lastEmittedChar = out[out.length - 1] ?? "";
      this.drainSentenceGate(false);
      return;
    }
    this.ensureFallbackMoodBeforeText(out);
    this.emittedAnything = true;
    this.lastEmittedChar = out[out.length - 1] ?? "";
    this.show(out);
  }

  private drain(final: boolean): void {
    if (this.atStart) {
      if (!final && MAY_BE_LONE_MOOD_RE.test(this.held)) return;
      this.held = this.held.replace(LONE_MOOD_RE, "[[$1]]");
    }
    for (;;) {
      const open = this.held.indexOf("[[");
      if (open === -1) {
        // A lone "[" at the very end may be the first half of "[[".
        const keep = !final && this.held.endsWith("[") ? 1 : 0;
        this.emit(this.held.slice(0, this.held.length - keep));
        this.held = this.held.slice(this.held.length - keep);
        return;
      }

      this.emit(this.held.slice(0, open));
      this.held = this.held.slice(open);

      const close = this.held.indexOf("]]");
      if (close === -1) {
        if (!final && this.held.length < MAX_TAG_LENGTH) return; // wait for the rest of the tag
        // Too long to be a tag (or the reply ended): it is ordinary text.
        this.emit("[[");
        this.held = this.held.slice(2);
        continue;
      }

      const name = this.held.slice(2, close).trim().toLowerCase();
      // A small model sometimes invents a mood ("[[curious]]"). At the start of a reply any
      // single word in double brackets is meant as a mood, so it is dropped, not shown.
      const invented =
        !this.emittedAnything &&
        this.bufferedText.length === 0 &&
        this.sentenceBuf.length === 0 &&
        INVENTED_MOOD.test(name);
      if (MOOD_SET.has(name) || invented) {
        const resolvedMood: Mood = MOOD_SET.has(name)
          ? (name as Mood)
          : Object.hasOwn(MOOD_ALIASES, name)
            ? (MOOD_ALIASES[name] ?? "neutral")
            : "neutral";
        const alreadyHasTurnMood =
          this.singleMoodPerTurn &&
          (this.turnMoodEmitted ||
            this.bufferedMoods.length > 0 ||
            this.sentencePendingMoods.length > 0);
        if (!alreadyHasTurnMood) {
          if (this.holdingForVerification) {
            this.bufferedMoods.push(resolvedMood);
          } else if (this.sentenceVerifier !== null && (!this.emittedAnything || this.sentenceBuf.length > 0)) {
            this.sentencePendingMoods.push(resolvedMood);
          } else {
            this.sink.mood(resolvedMood);
            this.turnMoodEmitted = true;
          }
        }
        // Drop the tag and the single space or newline that usually follows it.
        this.held = this.held.slice(close + 2).replace(/^[ \t]?\r?\n?/, "");
      } else {
        this.emit(this.held.slice(0, close + 2));
        this.held = this.held.slice(close + 2);
      }
    }
  }
}
