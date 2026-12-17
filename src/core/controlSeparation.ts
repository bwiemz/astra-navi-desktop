import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { findProtectedGameTarget, type AntiCheatBoundaryGuard } from "./antiCheatGuard.ts";
import {
  createInterruptionHold,
  type HoldTimers,
  type InterruptionHold,
} from "./interruptionHold.ts";
import { withoutSecrets } from "./secrets.ts";
import type { SpeculativeIntentCoordinator } from "./speculativeIntent.ts";
import type { TargetBounds } from "./semanticBridge.ts";
import type { UnifiedTargetBindingRegistry } from "./unifiedTargetBinding.ts";

/**
 * Strict 3-Way Control Separation (`silence_voice` | `pointer_takeover` | `cancel_task`).
 *
 * Security & usability invariants:
 * 1. `silence_voice` (`"be quiet"`, `"shh"`): stops TTS/audio immediately while PRESERVING
 *    active background jobs and passive build monitors (`wrongWorkStopped === 0`).
 * 2. `pointer_takeover` (`"leave my mouse alone"`, user mouse/keyboard takeover): synchronously
 *    suspends ALL pending UI inputs, invalidates ALL queued clicks/keystrokes, marks active bound
 *    UI targets as `"discarded_takeover"`, and blocks any new UI dispatches until explicit release
 *    (`postTakeoverInputs === 0`, `newUiDispatchesAfterTakeover === 0`), while PRESERVING passive
 *    read-only build monitoring & project tracking! Her own tools do not use this controller's
 *    queue: they are held back by the caller's `stopHands` (the app tells her daemon, whose tool
 *    gate then refuses whatever works his mouse, keyboard or windows), and the receipt's
 *    `handsStopped` says whether that took. Switching her hands back on (`onHandsOff(false)`, as
 *    "resume hands" does) ends the takeover and calls `releaseHands`.
 * 3. `cancel_task` (`"stop everything"`): terminates pending work cleanly and returns an explicit
 *    receipt listing EVERY already-committed side effect (never hiding committed effects).
 * 4. Protected Game Mode: refuses ALL game-surface UI dispatches synchronously (`0` dispatches).
 */

export type ControlCommandKind = "silence_voice" | "pointer_takeover" | "cancel_task";

export type PointerTakeoverSource =
  | "voice_command"
  | "user_pointer_input"
  | "user_keyboard_input"
  | "workspace_takeover"
  | "explicit_api";

export interface ClassifiedControlCommand {
  kind: ControlCommandKind;
  preservePassiveWatch: boolean;
  alsoSilenceVoice: boolean;
  matchedPhrase: string;
}

export interface CommittedSideEffectRecord {
  effectId: string;
  jobId?: string;
  kind: string;
  target: string;
  summary: string;
  committedAtMs: number;
  reversible?: boolean;
  receiptHash?: string;
}

export interface PassiveMonitorEntry {
  id: string;
  kind: "build_monitor" | "project_tracker" | "event_watcher";
  label: string;
  active: boolean;
  registeredAtMs: number;
}

export interface PendingUiInputRequest {
  inputId?: string;
  kind: "click" | "press" | "key" | "type" | "scroll";
  label?: string;
  bindingId?: string;
  app?: string;
  windowTitle?: string;
  bounds?: TargetBounds;
  execute: (signal: AbortSignal) => Promise<unknown> | unknown;
}

export interface PendingUiInputRecord {
  inputId: string;
  kind: PendingUiInputRequest["kind"];
  label: string;
  bindingId?: string;
  app?: string;
  windowTitle?: string;
  bounds?: TargetBounds;
  status:
    | "queued"
    | "dispatched"
    | "discarded_takeover"
    | "cancelled"
    | "blocked_game_mode"
    | "blocked_hands_off"
    | "failed";
  enqueuedAtMs: number;
}

export interface UiDispatchOutcome {
  dispatched: boolean;
  inputId: string;
  status: PendingUiInputRecord["status"];
  reason: string;
  output?: unknown;
}

export interface SilenceVoiceReceipt {
  command: "silence_voice";
  reason: string;
  audioStopped: boolean;
  holdSettled: boolean;
  preservedActiveJobs: string[];
  preservedPassiveMonitors: string[];
  wrongWorkStopped: number;
  atMs: number;
}

export interface PointerTakeoverReceipt {
  command: "pointer_takeover";
  source: PointerTakeoverSource;
  reason: string;
  audioStopped: boolean;
  suspendedUiJobs: string[];
  invalidatedPendingInputs: string[];
  discardedBindingIds: string[];
  preservedPassiveMonitors: string[];
  preservedBackgroundJobs: string[];
  /**
   * True only when the caller's `stopHands` held her own tools back for this takeover and that
   * took. False when there was no such hold, it failed, or it did not take.
   */
  handsStopped: boolean;
  /** Inputs sent through this controller's own queue only (`enqueueUiInput` / `dispatch*`). */
  postTakeoverInputs: number;
  /** As `postTakeoverInputs`: this controller's own queue only, which her tools do not use. */
  newUiDispatchesAfterTakeover: number;
  wrongWorkStopped: number;
  atMs: number;
}

export interface CancelTaskReceipt {
  command: "cancel_task";
  reason: string;
  audioStopped: boolean;
  terminatedJobIds: string[];
  discardedPendingInputs: string[];
  discardedBindingIds: string[];
  committedSideEffects: readonly CommittedSideEffectRecord[];
  summary: string;
  atMs: number;
}

export type ControlDispatchReceipt =
  | SilenceVoiceReceipt
  | PointerTakeoverReceipt
  | CancelTaskReceipt;

export interface ControlSeparationTelemetry {
  pointerTakeoverActive: boolean;
  pointerTakeoverSinceMs: number | null;
  voiceSilences: number;
  pointerTakeovers: number;
  taskCancellations: number;
  wrongWorkStopped: number;
  postTakeoverInputs: number;
  newUiDispatchesAfterTakeover: number;
  blockedPostTakeoverAttempts: number;
  gameModeBlockedDispatches: number;
  activePassiveMonitors: number;
  queuedUiInputs: number;
  committedSideEffectsRecorded: number;
}

/** Narrow structural contract for `AgentQueueManager` to keep the module graph acyclic. */
export interface ControlSeparationQueueLike {
  listSync(): readonly { id: string; state: string; executionPlane?: string }[];
  suspendUiJobsForTakeover(reason?: string): Promise<{
    suspendedUiJobIds: string[];
    preservedPassiveJobIds: string[];
    preservedBackgroundJobIds: string[];
  }>;
  resumeUiAfterTakeover?(): void;
  cancelAllPendingWithReceipt(reason?: string): Promise<{
    cancelledJobIds: string[];
    committedSideEffects: readonly CommittedSideEffectRecord[];
  }>;
}

export interface ControlSeparationControllerOptions {
  stopTtsAudio?: () => Promise<void> | void;
  agentQueue?: () => ControlSeparationQueueLike | null | undefined;
  bindingRegistry?: () => UnifiedTargetBindingRegistry | null | undefined;
  speculativeCoordinator?: () => SpeculativeIntentCoordinator | null | undefined;
  antiCheatGuard?: () => AntiCheatBoundaryGuard | null | undefined;
  isProtectedGameActive?: () => boolean;
  isHandsOff?: () => boolean;
  /** Gives her hands back where a takeover held them (her daemon), when the takeover ends. */
  releaseHands?: () => Promise<unknown> | unknown;
  onCancelExtraTasks?: (reason: string) => Promise<readonly string[]> | readonly string[];
  holdTimers?: Partial<HoldTimers>;
  nowMs?: () => number;
}

interface InternalPendingUiInput {
  record: PendingUiInputRecord;
  controller: AbortController;
  execute: (signal: AbortSignal) => Promise<unknown> | unknown;
}

const CANCEL_TASK_CORE_RE =
  /^(?:stop\s+everything|cancel\s+everything|abort\s+everything|kill\s+everything|cancel\s+all\s+(?:of\s+)?(?:the\s+|my\s+)?(?:tasks|jobs|work)|stop\s+all\s+(?:of\s+)?(?:the\s+|my\s+)?(?:tasks|jobs|work)|abort\s+all\s+(?:of\s+)?(?:the\s+|my\s+)?(?:tasks|jobs|work)|cancel\s+(?:the\s+|this\s+|current\s+|running\s+|active\s+)?(?:task|job)|abort\s+(?:the\s+|this\s+|current\s+|running\s+|active\s+)?(?:task|job))(?=$|[\s,;:.!\-—–])/i;

// A takeover holds her hands back, so a sentence that only mentions his mouse ("move my mouse to
// …") or a plain "I've got it" is not one.
const POINTER_TAKEOVER_CORE_RE =
  /^(?:leave\s+(?:my\s+|the\s+)?(?:mouse|cursor|pointer|keyboard)\s+alone|hands\s+off\s+(?:my\s+|the\s+)?(?:mouse|keyboard|pointer|cursor)|let\s+me\s+take\s+over(?:\s+(?:the\s+)?(?:mouse|keyboard|pointer|cursor|controls?|now|from\s+here))?|i(?:'ll|’ll|\s+will)\s+take\s+over(?:\s+(?:the\s+)?(?:mouse|keyboard|pointer|cursor|controls?|now|from\s+here))?|don['’]?t\s+(?:touch|move|use)\s+(?:my\s+|the\s+)?(?:mouse|keyboard|pointer|cursor)|do\s+not\s+(?:touch|move|use)\s+(?:my\s+|the\s+)?(?:mouse|keyboard|pointer|cursor)|stop\s+(?:clicking|typing|moving\s+(?:my\s+|the\s+)?(?:mouse|cursor|pointer)|using\s+(?:my\s+|the\s+)?(?:mouse|keyboard))|give\s+me\s+(?:back\s+)?(?:my\s+|the\s+)?(?:mouse|cursor|pointer|controls?)|i(?:'ve|’ve|\s+have)\s+got\s+(?:the\s+)?(?:mouse|cursor|pointer|controls?)|pointer\s+takeover)(?=$|[\s,;:.!\-—–])/i;

const SILENCE_VOICE_CORE_RE =
  /^(?:be\s+quiet|shh+|hush|quiet\s+please|quiet\s+down|shut\s+up|stay\s+quiet|work\s+quietly|mute\s+voice|silence\s+voice|keep\s+(?:working|going|watching|monitoring)\s+quietly|(?:stop|quit)\s+(?:talking|speaking|reading|narrating)(?:\s+(?:out\s+loud|aloud))?|(?:don['’]?t|do\s+not|no\s+need\s+to)\s+(?:talk|speak|read|narrate)(?:\s+(?:out\s+loud|aloud))?|quiet|silence)(?=$|[\s,;:.!\-—–])/i;

const SILENCE_HINT_RE =
  /\b(?:be\s+quiet|shh+|hush|quiet\s+down|stay\s+quiet|work\s+quietly|quietly|(?:stop|quit)\s+(?:talking|speaking|reading|narrating)|(?:don['’]?t|do\s+not|no\s+need\s+to)\s+(?:talk|speak|read|narrate))\b/i;

const KEEP_WATCHING_RE =
  /\b(?:keep\s+watching|watch\s+quietly|keep\s+monitoring|while\s+i\s+play|keep\s+tracking|keep\s+working|keep\s+going)\b/i;

const INTERROGATIVE_LEADIN_RE =
  /^(?:(?:hey|ok|okay|um|uh|so|well|wait|actually|by\s+the\s+way|quick\s+question|just\s+wondering|i(?:'m|’m|\s+am)\s+wondering|tell\s+me)[,\s]+)*(?:would|what(?:['’]?s|s)?|why(?:['’]?s|s)?|how(?:['’]?s|s)?|when(?:['’]?s|s)?|where(?:['’]?s|s)?|who(?:['’]?s|s)?|whose|which|should|could|can|is|isn['’]?t|are|aren['’]?t|do(?!\s+not\b)|does|doesn['’]?t|did|didn['’]?t|will|won['’]?t|was|were|has|have|had)\b/i;

const HYPOTHETICAL_OR_META_RE =
  /^\s*(?:what\s+if\b|if\b|when\s+i\s+(?:say|tell|ask|speak|type|use|press|click)\b|suppose\b|assuming\b|imagine\b|pretend\b|say\s+i\b|let['’]?s\s+say\b|in\s+case\b)|\b(?:if\s+(?:i|we|you|someone|somebody|a\s+user)\s+(?:say|said|tell|told|ask|asked|type|typed|speak|spoke|utter|use|call|hit|press|trigger|run|switch|change|stop|cancel)|when\s+(?:i|we|you|someone|somebody)\s+(?:say|said|tell|told|type|speak|use|trigger)|what\s+happens\s+(?:if|when)|suppose\s+(?:i|we|you)|imagine\s+(?:i|we|you)|let['’]?s\s+say\s+(?:i|we)|for\s+example|e\.g\.|such\s+as|testing\s+the\s+(?:phrase|command)|the\s+(?:phrase|command|words?)\s+|(?:i|you|he|she|they)\s+said|told\s+(?:me|you|her|him|us|them)\s+to|asked\s+(?:me|you|her|him|us|them)\s+to|explain(?:ing)?\s+(?:what|how)|describe\s+(?:what|how)|wonder(?:ing)?\s+(?:if|whether|what)|asking\s+(?:if|whether|what)|curious\s+(?:if|whether|what))\b/i;

const DIAGNOSTIC_OR_DESCRIPTIVE_RE =
  /\b(?:(?:mouse|cursor|pointer|trackpad|keyboard)\s+(?:is|was|feels?|seems?|keeps?|started|got|became|has\s+been)\s+(?:lagging|laggy|slow|sluggish|broken|stuck|frozen|jumping|drifting|glitching|stuttering|skipping|unresponsive|dead|disconnected|acting\s+up|not\s+working|weird)|switching\s+branches|(?:would|could|might|may|will|can|should|does|did|going\s+to|gonna)\s+(?:accidentally\s+|also\s+|still\s+|probably\s+|possibly\s+)?(?:cancel|abort|stop|kill))\b/i;

/**
 * Conditional, deferred, temporal, or hypothetical modifiers that disqualify an utterance from
 * executing as an immediate voice control directive.
 */
const CONDITIONAL_OR_DEFERRED_RE =
  /\b(?:only\s+if|even\s+if|if|unless|in\s+case|provided\s+(?:that\b)?|assuming\s+(?:that\b)?|should\s+(?:it|this|that|the)\b|otherwise|after|once|when|whenever|as\s+soon\s+as|until|till|before|next\s+time|later|afterwards?|eventually|someday|tomorrow|tonight|in\s+(?:a\s+few|\d+|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|sixty)\s+(?:seconds?|secs?|minutes?|mins?|hours?|hrs?)|when\s+(?:this|that|it|the\s+\w+)\s+(?:finishes?|ends?|completes?|fails?|crashes?|hangs?|stops?)|after\s+(?:this|that|the)\s+\w+)\b/i;

/**
 * UI-element nouns and descriptive/copula state predicates that turn an apparent command prefix
 * into a statement ABOUT a UI element or feature (e.g. `"Cancel the job button is greyed out"`).
 */
const UI_OR_DESCRIPTIVE_CONTINUATION_RE =
  /\b(?:buttons?|options?|icons?|labels?|tabs?|menus?|keys?|hotkeys?|shortcuts?|commands?|links?|features?|modes?|settings?|switch(?:es)?|toggles?|checkbox(?:es)?|dialogs?|modals?|prompts?|banners?|badges?|toasts?|widgets?|tooltips?|items?|entries|is|was|were|are|looks|seems|appears|feels|keeps|says|reads|shows|means|doesn['’]?t|does\s+not|won['’]?t|will\s+not|isn['’]?t|is\s+not|aren['’]?t|are\s+not|wasn['’]?t|was\s+not|can['’]?t|cannot|couldn['’]?t|wouldn['’]?t|shouldn['’]?t|has|had|have|greyed\s+out|grayed\s+out|disabled|enabled|missing|broken|stuck|hidden|clickable|unclickable|visible|invisible)\b/i;

const QUOTED_SPAN_PATTERNS: readonly RegExp[] = [
  /"[^"]*"/g,
  /“[^”]*”/g,
  /`[^`]*`/g,
  /(?:^|[\s([{:,\-—–])‘(?:[^’]|(?<=\w)’(?=\w))+’(?=$|[\s)\]}:;,.!?—–])/g,
  /(?:^|[\s([{:,\-—–])'(?:[^']|(?<=\w)'(?=\w))+'(?=$|[\s)\]}:;,.!?—–])/g,
];

function hasQuotedSpan(text: string): boolean {
  for (const re of QUOTED_SPAN_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) return true;
  }
  return false;
}

const BUILTIN_CONTROL_OPENERS: readonly RegExp[] = [
  /^(?:hey|hi|hello|yo|ok|okay)\s+(?:astra(?:\s+navi)?|ai-?chan)(?=$|[\s,;:\-—–!])/i,
  /^(?:astra(?:\s+navi)?|ai-?chan)(?=$|[\s,;:\-—–!])/i,
  /^(?:go\s+ahead\s+and|all\s+right|hold\s+on|right\s+now|excuse\s+me)(?=$|[\s,;:\-—–!])/i,
  /^(?:please|actually|okay|ok|hey|alright|wait|just|now|immediately|seriously|listen|sorry|uh|um)(?=$|[\s,;:\-—–!])/i,
  /^(?:no|nope)(?=[,;:\-—–!])/i,
];

const CANCEL_SAFE_TAIL_TOKENS: readonly RegExp[] = [
  /^(?:right\s+now|at\s+once|for\s+now|thank\s+you|astra\s+navi)(?=$|[\s,;:.!\-—–])/i,
  /^(?:now|immediately|please|thanks|astra|ai-?chan)(?=$|[\s,;:.!\-—–])/i,
];

const SHARED_COMPANION_TAIL_TOKENS: readonly RegExp[] = [
  /^(?:just\s+)?keep\s+(?:watching|monitoring|tracking|working|going|listening)(?:\s+(?:quietly|silently|in\s+the\s+background))?(?=$|[\s,;:.!\-—–])/i,
  /^(?:just\s+)?(?:don['’]?t|do\s+not)\s+(?:stop|cancel|abort|kill|halt)(?:\s+(?:everything|working|all\s+(?:of\s+)?(?:the\s+|my\s+)?(?:tasks|jobs|work|it)|(?:the|that|this)\s+(?:current\s+|running\s+|active\s+)?(?:calculation|task|job|work)|it|that|this|all))?(?=$|[\s,;:.!\-—–])/i,
  /^(?:watch\s+quietly|work\s+quietly|stay\s+quiet|be\s+quiet|quiet\s+please)(?=$|[\s,;:.!\-—–])/i,
  /^(?:stop|quit)\s+(?:talking|speaking|reading|narrating)(?:\s+(?:out\s+loud|aloud))?(?=$|[\s,;:.!\-—–])/i,
  /^(?:don['’]?t|do\s+not|no\s+need\s+to)\s+(?:talk|speak|read|narrate)(?:\s+(?:out\s+loud|aloud))?(?=$|[\s,;:.!\-—–])/i,
  /^while\s+i(?:\s+(?:play|work|type|read|think|listen|game|drive|finish|handle\s+(?:this|it)|do\s+this|take\s+over)|(?:'m|’m|\s+am)\s+(?:on\s+a\s+call|in\s+a\s+meeting|playing|working|typing))(?=$|[\s,;:.!\-—–])/i,
  /^(?:from\s+here|right\s+now|for\s+now|thank\s+you|astra\s+navi)(?=$|[\s,;:.!\-—–])/i,
  /^(?:quietly|now|immediately|please|thanks|astra|ai-?chan)(?=$|[\s,;:.!\-—–])/i,
];

/**
 * Leading negated-cancel clause that may introduce a compound `silence_voice` directive
 * (e.g. `"don't stop everything, just quiet down"`, `"don't stop everything, just stop talking"`,
 * `"never mind, don't stop, just be quiet"`). Plain negated cancel without a silence clause stays
 * `null` here (never `cancel_task`).
 */
const NEGATED_CANCEL_SILENCE_LEADIN_RE =
  /^((?:(?:never\s*mind|nevermind)[,;:\-—–!\s]+)?(?:(?:wait|no|nope|actually|sorry|okay|ok|alright|all\s+right|hold\s+on)[,;:\-—–!\s]+)?(?:(?:please|just)[,;:\-—–!\s]+)?)((?:don['’]?t|do\s+not)\s+(?:stop|cancel|abort|kill|halt)(?:\s+(?:everything|working|all\s+(?:of\s+)?(?:the\s+|my\s+)?(?:tasks|jobs|work|it)|(?:the|that|this)\s+(?:current\s+|running\s+|active\s+)?(?:calculation|task|job|work)|it|that|this|all))?)(?=$|[\s,;:.!\-—–])/i;

const NEGATED_CANCEL_SILENCE_SEP_RE =
  /^(?:[,;:\-—–!]+\s*(?:(?:and|but)\s+)?|\s+(?:and|but)\s+|\s+(?:just|please)\s+)(?:(?:please|just)\s+)?/i;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
}

function buildCustomWakeOpenerPatterns(wakeNames?: readonly string[]): readonly RegExp[] {
  if (!wakeNames || wakeNames.length === 0) return [];
  const patterns: RegExp[] = [];
  for (const raw of wakeNames) {
    const trimmed = raw.trim();
    if (trimmed.length < 2) continue;
    const escaped = escapeRegexLiteral(trimmed);
    patterns.push(
      new RegExp(`^(?:(?:hey|hi|hello|yo|ok|okay)\\s+)?${escaped}(?=$|[\\s,;:\\-—–!])`, "i"),
    );
  }
  return patterns;
}

function buildCustomWakeTailPatterns(wakeNames?: readonly string[]): readonly RegExp[] {
  if (!wakeNames || wakeNames.length === 0) return [];
  const patterns: RegExp[] = [];
  for (const raw of wakeNames) {
    const trimmed = raw.trim();
    if (trimmed.length < 2) continue;
    const escaped = escapeRegexLiteral(trimmed);
    patterns.push(new RegExp(`^${escaped}(?=$|[\\s,;:.!\\-—–])`, "i"));
  }
  return patterns;
}

function isInterrogativeUtterance(text: string): boolean {
  if (text.includes("?")) return true;
  return INTERROGATIVE_LEADIN_RE.test(text);
}

function isInsideQuotedSpan(text: string, start: number, end: number): boolean {
  for (const re of QUOTED_SPAN_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const spanStart = m.index;
      const spanEnd = m.index + m[0].length;
      if (start >= spanStart && end <= spanEnd) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strips leading polite/conversational openers (`"please"`, `"hey astra"`, `"astra,"`,
 * `"actually,"`, `"okay,"`, etc.) strictly from the start of the utterance in linear O(n) time.
 * Never strips negations (`"don't"`, `"never"`), articles (`"the"`), or conditional clauses.
 */
function stripControlOpeners(text: string, extraOpeners: readonly RegExp[] = []): string {
  let remaining = text.trimStart();
  const openers =
    extraOpeners.length > 0 ? [...extraOpeners, ...BUILTIN_CONTROL_OPENERS] : BUILTIN_CONTROL_OPENERS;
  // Cap iterations to guard against zero-width matches; every match consumes >= 1 char.
  for (let steps = 0; steps < 12 && remaining.length > 0; steps += 1) {
    let matched = false;
    for (const re of openers) {
      const m = re.exec(remaining);
      if (!m || m[0].length === 0) continue;
      const after = remaining.slice(m[0].length);
      // An opener must be followed by separator punctuation/whitespace before the core command.
      const sep = /^[\s,;:\-—–!]+/.exec(after);
      if (!sep || sep[0].length === 0) continue;
      remaining = after.slice(sep[0].length);
      matched = true;
      break;
    }
    if (!matched) break;
  }
  return remaining;
}

/**
 * Consumes the ENTIRE trailing substring after a core control phrase using ONLY explicitly
 * allowed immediate/polite/companion tail tokens in linear O(n) time.
 * Any unconsumed condition, deferral, temporal modifier, UI noun, or description fails closed (`false`).
 */
function consumeSafeTail(
  tail: string,
  allowedTokens: readonly RegExp[],
  options: { allowConjunctions: boolean },
): boolean {
  // Reject any conditional/deferred/temporal modifier or UI/descriptive continuation in the tail.
  if (CONDITIONAL_OR_DEFERRED_RE.test(tail) || UI_OR_DESCRIPTIVE_CONTINUATION_RE.test(tail)) {
    return false;
  }
  // Strip ONLY terminal sentence punctuation (`.` / `!`, never `?`) in linear O(n) time.
  let remaining = tail.trim();
  while (remaining.endsWith(".") || remaining.endsWith("!")) {
    remaining = remaining.slice(0, -1);
  }
  remaining = remaining.trim();
  for (let steps = 0; steps < 16 && remaining.length > 0; steps += 1) {
    // Strip leading delimiter between the core phrase (or previous tail token) and the next token.
    remaining = remaining.replace(/^[,;:\-—–!\s]+/, "");
    if (remaining.length === 0) return true;
    if (options.allowConjunctions) {
      remaining = remaining.replace(/^(?:and|but)\s+/i, "");
    }
    let matched = false;
    for (const re of allowedTokens) {
      const m = re.exec(remaining);
      if (!m || m[0].length === 0) continue;
      remaining = remaining.slice(m[0].length).trimStart();
      matched = true;
      break;
    }
    if (!matched) return false;
  }
  return remaining.length === 0;
}

/**
 * True when an utterance contains any conditional, deferred, temporal, hypothetical, interrogative,
 * or quoted-meta framing that disqualifies it from immediate destructive control execution.
 */
export function hasDisqualifyingControlModifier(utterance: string): boolean {
  const clean = sanitizeText(utterance, 320);
  if (!clean) return false;
  return (
    isInterrogativeUtterance(clean) ||
    HYPOTHETICAL_OR_META_RE.test(clean) ||
    DIAGNOSTIC_OR_DESCRIPTIVE_RE.test(clean) ||
    CONDITIONAL_OR_DEFERRED_RE.test(clean) ||
    hasQuotedSpan(clean)
  );
}

function sanitizeText(value: string | undefined, maxChars = 180): string {
  if (!value) return "";
  return withoutSecrets(value).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

/**
 * Classifies a spoken/text control directive strictly into one of the 3 separated control planes:
 * `silence_voice`, `pointer_takeover`, or `cancel_task` (or `null` for ordinary conversation).
 *
 * Whole-utterance validation & fail-closed safety invariants:
 * - Validates the ENTIRE utterance (after stripping polite/address openers like `please`,
 *   `hey astra`, `astra,`, `actually,`, `okay,`) rather than substring-matching a command prefix.
 * - Questions / interrogatives (`"Would switching branches cancel the job?"`, `"What happens if I
 *   say stop everything?"`, `"Why is my mouse lagging?"`), hypothetical/meta framing (`"if I say"`,
 *   `"when I say"`, `"suppose I say"`, quoted phrases `"..."`/`'...'`), diagnostic statements
 *   (`"my mouse is lagging"`, `"switching branches"`), conditional/deferred/temporal modifiers
 *   (`"Cancel the job if it fails"`, `"Cancel the job only if it fails"`, `"Stop everything after
 *   this build finishes"`, `"in 5 minutes"`, `"once this completes"`, `"unless"`, `"until"`), and
 *   UI-element/descriptive noun-phrase continuations (`"Cancel the job button is greyed out"`,
 *   `"Stop everything hotkey doesn't work"`) ALWAYS return `null`.
 * - Negated directives (`"Don't stop everything"`, `"do not stop"`, `"never cancel"`,
 *   `"please don't stop everything"`) -> `null` (NEVER `cancel_task`!).
 * - Once the core imperative phrase + optional safe companion tail (`and keep watching quietly`,
 *   `for now`, `right now`, `please`, `thanks`) is consumed, ANY unconsumed trailing text fails
 *   closed to `null`.
 * - `"Actually, leave my mouse alone and keep watching quietly while I play."` -> `pointer_takeover`
 *   (with `preservePassiveWatch: true`, `alsoSilenceVoice: true`), NEVER `cancel_task`!
 * - `"be quiet"` / `"shh"` / `"Stop reading, keep working"` / `"Stop talking and keep going"` ->
 *   `silence_voice`, NEVER `cancel_task`!
 * - `"stop everything"` / `"cancel the job"` / `"cancel all tasks"` (direct whole-utterance
 *   imperatives) -> `cancel_task`.
 */
export function classifyControlCommand(
  utterance: string,
  options?: { wakeNames?: readonly string[] },
): ClassifiedControlCommand | null {
  const clean = sanitizeText(utterance, 320);
  if (!clean) return null;

  // Whole-utterance pre-check: reject questions/interrogatives, hypothetical/meta mentions,
  // diagnostic statements, and conditional/deferred/temporal modifiers before matching any plane.
  if (
    isInterrogativeUtterance(clean) ||
    HYPOTHETICAL_OR_META_RE.test(clean) ||
    DIAGNOSTIC_OR_DESCRIPTIVE_RE.test(clean) ||
    CONDITIONAL_OR_DEFERRED_RE.test(clean)
  ) {
    return null;
  }

  const customOpeners = buildCustomWakeOpenerPatterns(options?.wakeNames);
  const customTails = buildCustomWakeTailPatterns(options?.wakeNames);
  const stripped = stripControlOpeners(clean, customOpeners);
  if (!stripped) return null;

  const strippedOffset = clean.length - stripped.length;
  const cancelTailTokens =
    customTails.length > 0 ? [...CANCEL_SAFE_TAIL_TOKENS, ...customTails] : CANCEL_SAFE_TAIL_TOKENS;
  const companionTailTokens =
    customTails.length > 0
      ? [...SHARED_COMPANION_TAIL_TOKENS, ...customTails]
      : SHARED_COMPANION_TAIL_TOKENS;

  // 1. Destructive `cancel_task`: strict whole-utterance match (opener + core + safe immediate/polite tail).
  const cancelMatch = CANCEL_TASK_CORE_RE.exec(stripped);
  if (
    cancelMatch &&
    !isInsideQuotedSpan(clean, strippedOffset, strippedOffset + cancelMatch[0].length)
  ) {
    const tail = stripped.slice(cancelMatch[0].length);
    if (consumeSafeTail(tail, cancelTailTokens, { allowConjunctions: false })) {
      return {
        kind: "cancel_task",
        preservePassiveWatch: false,
        alsoSilenceVoice: true,
        matchedPhrase: cancelMatch[0],
      };
    }
    return null;
  }

  // 2. `pointer_takeover`: strict whole-utterance match (opener + core + optional safe companion tail).
  const takeoverMatch = POINTER_TAKEOVER_CORE_RE.exec(stripped);
  if (
    takeoverMatch &&
    !isInsideQuotedSpan(clean, strippedOffset, strippedOffset + takeoverMatch[0].length)
  ) {
    const tail = stripped.slice(takeoverMatch[0].length);
    if (consumeSafeTail(tail, companionTailTokens, { allowConjunctions: true })) {
      const keepWatching = KEEP_WATCHING_RE.test(stripped);
      const quietHint = SILENCE_HINT_RE.test(tail);
      return {
        kind: "pointer_takeover",
        preservePassiveWatch: keepWatching || true,
        alsoSilenceVoice: quietHint,
        matchedPhrase: takeoverMatch[0],
      };
    }
    return null;
  }

  // 3. `silence_voice`: strict whole-utterance match (opener + core + optional safe companion tail).
  const silenceMatch = SILENCE_VOICE_CORE_RE.exec(stripped);
  if (
    silenceMatch &&
    !isInsideQuotedSpan(clean, strippedOffset, strippedOffset + silenceMatch[0].length)
  ) {
    const tail = stripped.slice(silenceMatch[0].length);
    if (consumeSafeTail(tail, companionTailTokens, { allowConjunctions: true })) {
      return {
        kind: "silence_voice",
        preservePassiveWatch: true,
        alsoSilenceVoice: true,
        matchedPhrase: silenceMatch[0],
      };
    }
    return null;
  }

  // 3b. Compound negated-cancel + `silence_voice` ("don't stop everything, just quiet down",
  //     "don't stop everything, just stop talking", "never mind, don't stop, just be quiet"):
  //     silence speech WITHOUT cancelling or editing active/held work! Plain negated cancel
  //     with no silence clause still returns `null` (never `cancel_task`).
  const negatedLead = NEGATED_CANCEL_SILENCE_LEADIN_RE.exec(stripped);
  if (
    negatedLead &&
    !isInsideQuotedSpan(clean, strippedOffset, strippedOffset + negatedLead[0].length)
  ) {
    const afterLead = stripped.slice(negatedLead[0].length);
    const sepMatch = NEGATED_CANCEL_SILENCE_SEP_RE.exec(afterLead);
    if (sepMatch) {
      const silenceOffsetInStripped = negatedLead[0].length + sepMatch[0].length;
      const silencePart = stripped.slice(silenceOffsetInStripped);
      const compoundSilence = SILENCE_VOICE_CORE_RE.exec(silencePart);
      if (
        compoundSilence &&
        !isInsideQuotedSpan(
          clean,
          strippedOffset + silenceOffsetInStripped,
          strippedOffset + silenceOffsetInStripped + compoundSilence[0].length,
        )
      ) {
        const tail = silencePart.slice(compoundSilence[0].length);
        if (consumeSafeTail(tail, companionTailTokens, { allowConjunctions: true })) {
          // Exclude any leading retraction/politeness opener ("never mind, ", "please ") from
          // `matchedPhrase` so `opensWithPhrase` aligns with the opener-stripped utterance.
          const matchedStart = negatedLead[1]?.length ?? 0;
          return {
            kind: "silence_voice",
            preservePassiveWatch: true,
            alsoSilenceVoice: true,
            matchedPhrase: stripped.slice(
              matchedStart,
              silenceOffsetInStripped + compoundSilence[0].length,
            ),
          };
        }
      }
    }
  }

  return null;
}

/**
 * Enforces strict separation between voice silencing, user pointer takeover, and full task
 * cancellation across `InterruptionHold`, `AgentQueueManager`, `UnifiedTargetBindingRegistry`,
 * pending UI click/keystroke queues, passive build monitors, and protected Game Mode.
 */
export class ControlSeparationController {
  private readonly options: ControlSeparationControllerOptions;
  private readonly nowMs: () => number;

  private activeHold: InterruptionHold | null = null;
  private pointerTakeoverActive = false;
  private pointerTakeoverSinceMs: number | null = null;

  private readonly pendingUiInputs = new Map<string, InternalPendingUiInput>();
  private readonly inFlightUiInputs = new Map<string, InternalPendingUiInput>();
  private readonly passiveMonitors = new Map<string, PassiveMonitorEntry>();
  private readonly committedSideEffects = new Map<string, CommittedSideEffectRecord>();

  private voiceSilences = 0;
  private pointerTakeovers = 0;
  private taskCancellations = 0;
  private wrongWorkStopped = 0;
  private postTakeoverInputs = 0;
  private newUiDispatchesAfterTakeover = 0;
  private blockedPostTakeoverAttempts = 0;
  private gameModeBlockedDispatches = 0;

  constructor(options: ControlSeparationControllerOptions = {}) {
    this.options = options;
    this.nowMs = options.nowMs ?? (() => performance.now());
  }

  beginInterruptionHold(timers?: Partial<HoldTimers>): InterruptionHold {
    if (this.activeHold?.isHeld()) {
      return this.activeHold;
    }
    this.activeHold = createInterruptionHold({
      ...this.options.holdTimers,
      ...timers,
    });
    return this.activeHold;
  }

  getActiveHold(): InterruptionHold | null {
    return this.activeHold?.isHeld() ? this.activeHold : null;
  }

  isPointerTakeoverActive(): boolean {
    return this.pointerTakeoverActive;
  }

  /** Registers a passive read-only monitor (build log / project tracker) preserved across silence & pointer takeover. */
  registerPassiveMonitor(input: {
    id: string;
    kind: PassiveMonitorEntry["kind"];
    label: string;
  }): PassiveMonitorEntry {
    const entry: PassiveMonitorEntry = {
      id: sanitizeText(input.id, 120) || randomUUID(),
      kind: input.kind,
      label: sanitizeText(input.label, 160) || input.id,
      active: true,
      registeredAtMs: this.nowMs(),
    };
    this.passiveMonitors.set(entry.id, entry);
    return { ...entry };
  }

  unregisterPassiveMonitor(id: string): boolean {
    return this.passiveMonitors.delete(id);
  }

  getPassiveMonitors(): PassiveMonitorEntry[] {
    return [...this.passiveMonitors.values()].filter((m) => m.active).map((m) => ({ ...m }));
  }

  /** Records an already-committed side effect so `cancel_task` always reports an honest receipt. */
  recordCommittedSideEffect(
    input: Omit<CommittedSideEffectRecord, "effectId" | "committedAtMs"> & {
      effectId?: string;
      committedAtMs?: number;
    },
  ): CommittedSideEffectRecord {
    const record: CommittedSideEffectRecord = {
      effectId: sanitizeText(input.effectId, 120) || `eff_${randomUUID()}`,
      ...(input.jobId ? { jobId: sanitizeText(input.jobId, 120) } : {}),
      kind: sanitizeText(input.kind, 80) || "side_effect",
      target: sanitizeText(input.target, 200) || "unknown",
      summary: sanitizeText(input.summary, 240) || `${input.kind} on ${input.target}`,
      committedAtMs: input.committedAtMs ?? this.nowMs(),
      ...(typeof input.reversible === "boolean" ? { reversible: input.reversible } : {}),
      ...(input.receiptHash ? { receiptHash: sanitizeText(input.receiptHash, 128) } : {}),
    };
    this.committedSideEffects.set(record.effectId, record);
    return { ...record };
  }

  getCommittedSideEffects(): CommittedSideEffectRecord[] {
    return [...this.committedSideEffects.values()].map((e) => ({ ...e }));
  }

  private isGameSurfaceBlocked(input?: { app?: string; windowTitle?: string }): boolean {
    if (this.options.isProtectedGameActive?.() === true) return true;
    if (this.options.antiCheatGuard?.()?.isVirtualHidLocked() === true) return true;
    if (input && findProtectedGameTarget(input.app, input.windowTitle)) return true;
    return false;
  }

  /**
   * Enqueues a pending UI input (click/keystroke). Fails closed synchronously if pointer takeover,
   * protected Game Mode, or Hands-Off is active (`postTakeoverInputs === 0`, `0` game-surface inputs).
   */
  enqueueUiInput(request: PendingUiInputRequest): {
    queued: boolean;
    record: PendingUiInputRecord;
    reason: string;
  } {
    const inputId = sanitizeText(request.inputId, 120) || `ui_${randomUUID()}`;
    const baseRecord: PendingUiInputRecord = {
      inputId,
      kind: request.kind,
      label: sanitizeText(request.label, 140) || request.kind,
      ...(request.bindingId ? { bindingId: request.bindingId } : {}),
      ...(request.app ? { app: sanitizeText(request.app, 120) } : {}),
      ...(request.windowTitle ? { windowTitle: sanitizeText(request.windowTitle, 160) } : {}),
      ...(request.bounds ? { bounds: { ...request.bounds } } : {}),
      status: "queued",
      enqueuedAtMs: this.nowMs(),
    };

    if (this.options.isHandsOff?.() === true) {
      baseRecord.status = "blocked_hands_off";
      return {
        queued: false,
        record: baseRecord,
        reason: "Blocked UI input enqueue while Hands-Off is active.",
      };
    }

    if (this.isGameSurfaceBlocked(request)) {
      baseRecord.status = "blocked_game_mode";
      this.gameModeBlockedDispatches += 1;
      return {
        queued: false,
        record: baseRecord,
        reason: "Blocked UI input enqueue while protected Game Mode is active.",
      };
    }

    if (this.pointerTakeoverActive) {
      baseRecord.status = "discarded_takeover";
      this.blockedPostTakeoverAttempts += 1;
      return {
        queued: false,
        record: baseRecord,
        reason: "Blocked UI input enqueue while user pointer takeover is active.",
      };
    }

    this.pendingUiInputs.set(inputId, {
      record: baseRecord,
      controller: new AbortController(),
      execute: request.execute,
    });

    return {
      queued: true,
      record: { ...baseRecord },
      reason: "Queued pending UI input.",
    };
  }

  /**
   * Dispatches a specific queued UI input if and only if it has NOT been invalidated by pointer
   * takeover, cancellation, Hands-Off, or protected Game Mode.
   */
  async dispatchQueuedUiInput(inputId: string): Promise<UiDispatchOutcome> {
    const item = this.pendingUiInputs.get(inputId);
    if (!item) {
      return {
        dispatched: false,
        inputId,
        status: this.pointerTakeoverActive ? "discarded_takeover" : "cancelled",
        reason: this.pointerTakeoverActive
          ? "Queued UI input was invalidated by pointer takeover."
          : "Queued UI input not found or already invalidated.",
      };
    }

    if (this.options.isHandsOff?.() === true) {
      item.record.status = "blocked_hands_off";
      item.controller.abort("hands_off");
      this.pendingUiInputs.delete(inputId);
      return {
        dispatched: false,
        inputId,
        status: "blocked_hands_off",
        reason: "Blocked UI dispatch because Hands-Off is active.",
      };
    }

    if (this.isGameSurfaceBlocked(item.record)) {
      item.record.status = "blocked_game_mode";
      item.controller.abort("protected_game_mode");
      this.pendingUiInputs.delete(inputId);
      this.gameModeBlockedDispatches += 1;
      return {
        dispatched: false,
        inputId,
        status: "blocked_game_mode",
        reason: "Blocked UI dispatch over protected Game Mode surface.",
      };
    }

    if (this.pointerTakeoverActive || item.controller.signal.aborted) {
      item.record.status = "discarded_takeover";
      this.pendingUiInputs.delete(inputId);
      this.blockedPostTakeoverAttempts += 1;
      return {
        dispatched: false,
        inputId,
        status: "discarded_takeover",
        reason: "Blocked UI dispatch because user pointer takeover invalidated pending clicks.",
      };
    }

    this.pendingUiInputs.delete(inputId);
    this.inFlightUiInputs.set(inputId, item);
    if (this.pointerTakeoverActive) {
      this.newUiDispatchesAfterTakeover += 1;
    }
    try {
      const output = await item.execute(item.controller.signal);
      if (this.pointerTakeoverActive || item.controller.signal.aborted) {
        // Real accounting: if an in-flight input ignored AbortSignal and resolved after takeover,
        // record it honestly in postTakeoverInputs rather than returning a hardcoded zero.
        if (this.pointerTakeoverActive) {
          this.postTakeoverInputs += 1;
        }
        item.record.status = this.pointerTakeoverActive ? "discarded_takeover" : "cancelled";
        return {
          dispatched: false,
          inputId,
          status: item.record.status,
          reason: this.pointerTakeoverActive
            ? "In-flight UI input settled after user pointer takeover."
            : "In-flight UI input was aborted before completion.",
        };
      }
      item.record.status = "dispatched";
      return {
        dispatched: true,
        inputId,
        status: "dispatched",
        reason: "UI input dispatched cleanly.",
        output,
      };
    } catch (error) {
      item.record.status =
        item.controller.signal.aborted && this.pointerTakeoverActive
          ? "discarded_takeover"
          : item.controller.signal.aborted
            ? "cancelled"
            : "failed";
      return {
        dispatched: false,
        inputId,
        status: item.record.status,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.inFlightUiInputs.delete(inputId);
    }
  }

  /**
   * Attempts an immediate UI dispatch through the same fail-closed takeover/game/Hands-Off gates.
   */
  async dispatchUiInputNow(request: PendingUiInputRequest): Promise<UiDispatchOutcome> {
    const enqueued = this.enqueueUiInput(request);
    if (!enqueued.queued) {
      return {
        dispatched: false,
        inputId: enqueued.record.inputId,
        status: enqueued.record.status,
        reason: enqueued.reason,
      };
    }
    return this.dispatchQueuedUiInput(enqueued.record.inputId);
  }

  /**
   * Synchronously propagates Hands-Off to speculative prep, and when toggled ON aborts queued &
   * in-flight UI inputs, revokes active unified target bindings, and settles any active hold.
   */
  onHandsOff(off: boolean): { abortedInputs: string[]; revokedBindings: string[] } {
    this.options.speculativeCoordinator?.()?.setHandsOff(off);
    if (!off) {
      // Her hands given back ("resume hands", or the tray switch) end a takeover too, even one
      // this controller no longer remembers (her daemon may hold it from before).
      this.releasePointerTakeover();
      return { abortedInputs: [], revokedBindings: [] };
    }
    if (this.activeHold?.isHeld()) {
      this.activeHold.settle("stop");
    }
    const abortedInputs: string[] = [];
    for (const [id, item] of this.pendingUiInputs.entries()) {
      item.record.status = "blocked_hands_off";
      item.controller.abort("hands_off");
      abortedInputs.push(id);
    }
    this.pendingUiInputs.clear();
    for (const [id, item] of this.inFlightUiInputs.entries()) {
      item.record.status = "blocked_hands_off";
      item.controller.abort("hands_off");
      abortedInputs.push(id);
    }
    const revokedBindings = this.options.bindingRegistry?.()?.revokeAllActive() ?? [];
    return { abortedInputs, revokedBindings };
  }

  /**
   * Control Plane 1: `silence_voice` (`"be quiet"` / `"shh"`).
   * Stops TTS/audio immediately while preserving ALL active background jobs & build monitors.
   */
  async silenceVoice(reason = "user_silence_voice"): Promise<SilenceVoiceReceipt> {
    const atMs = this.nowMs();
    const queue = this.options.agentQueue?.() ?? null;
    const jobsBefore = new Set(
      queue
        ? queue
            .listSync()
            .filter((j) => j.state === "running" || j.state === "queued")
            .map((j) => j.id)
        : [],
    );
    const monitorsBefore = new Set(this.getPassiveMonitors().map((m) => m.id));

    const holdSettled = this.activeHold?.isHeld()
      ? this.activeHold.settle("silence_voice")
      : false;

    let audioStopped = false;
    if (this.options.stopTtsAudio) {
      await Promise.resolve(this.options.stopTtsAudio());
      audioStopped = true;
    }

    const preservedActiveJobs = queue
      ? queue
          .listSync()
          .filter((j) => j.state === "running" || j.state === "queued")
          .map((j) => j.id)
      : [];
    const preservedPassiveMonitors = this.getPassiveMonitors().map((m) => m.id);

    const activeAfterSet = new Set(preservedActiveJobs);
    const monitorsAfterSet = new Set(preservedPassiveMonitors);
    let stoppedWrong = 0;
    for (const id of jobsBefore) {
      if (!activeAfterSet.has(id)) stoppedWrong += 1;
    }
    for (const id of monitorsBefore) {
      if (!monitorsAfterSet.has(id)) stoppedWrong += 1;
    }
    this.wrongWorkStopped += stoppedWrong;

    this.voiceSilences += 1;

    return {
      command: "silence_voice",
      reason: sanitizeText(reason, 120) || "user_silence_voice",
      audioStopped,
      holdSettled,
      preservedActiveJobs,
      preservedPassiveMonitors,
      wrongWorkStopped: stoppedWrong,
      atMs,
    };
  }

  /**
   * Control Plane 2: `pointer_takeover` (`"leave my mouse alone"` / user mouse or keyboard input).
   *
   * Synchronously blocks new UI dispatches, invalidates ALL queued & in-flight clicks/keystrokes,
   * marks active bound targets `"discarded_takeover"`, and suspends UI-interactive queue jobs
   * while preserving passive read-only build monitoring & project tracking.
   *
   * `stopHands` holds her own tools back (they never use this controller's queue) and says
   * whether that took; it runs once the takeover has taken hold.
   */
  async pointerTakeover(
    source: PointerTakeoverSource = "voice_command",
    options: {
      reason?: string;
      alsoSilenceVoice?: boolean;
      stopHands?: () => Promise<boolean> | boolean;
    } = {},
  ): Promise<PointerTakeoverReceipt> {
    const atMs = this.nowMs();
    const reason = sanitizeText(options.reason, 140) || `pointer_takeover:${source}`;
    const queue = this.options.agentQueue?.() ?? null;
    const passiveBefore = new Set([
      ...this.getPassiveMonitors().map((m) => m.id),
      ...(queue
        ? queue
            .listSync()
            .filter(
              (j) =>
                (j.state === "running" || j.state === "queued") &&
                j.executionPlane === "passive_monitor",
            )
            .map((j) => j.id)
        : []),
    ]);

    // 1. Synchronous takeover latch BEFORE any async work: zero post-takeover inputs can slip through.
    this.pointerTakeoverActive = true;
    this.pointerTakeoverSinceMs = atMs;

    // 2. Synchronously abort & discard every queued AND in-flight click / keystroke.
    const invalidatedPendingInputs: string[] = [];
    for (const [id, item] of this.pendingUiInputs.entries()) {
      item.record.status = "discarded_takeover";
      item.controller.abort(reason);
      invalidatedPendingInputs.push(id);
    }
    this.pendingUiInputs.clear();
    for (const [id, item] of this.inFlightUiInputs.entries()) {
      item.record.status = "discarded_takeover";
      item.controller.abort(reason);
      invalidatedPendingInputs.push(id);
    }

    // 3. Synchronously discard every pending UnifiedTargetBinding so bound clicks cannot execute.
    const discardedBindingIds =
      this.options.bindingRegistry?.()?.invalidateForTakeover() ?? [];

    // 4. Settle any active voice interruption hold cleanly without cancelling passive monitors.
    if (this.activeHold?.isHeld()) {
      this.activeHold.settle("pointer_takeover");
    }

    // 4b. Her own hands, sent off before anything slower and waited for only at the receipt, so a
    // slow daemon does not keep her talking: only a hold that took counts.
    const { stopHands } = options;
    const handsHeld: Promise<boolean> = stopHands
      ? new Promise<boolean>((resolve) => resolve(stopHands())).then(
          (took) => took === true,
          (error: unknown) => {
            console.warn("[control] a takeover could not hold her hands back:", error);
            return false;
          },
        )
      : Promise.resolve(false);

    // 5. Optionally silence voice if the utterance also requested quietness ("keep watching quietly").
    let audioStopped = false;
    if (options.alsoSilenceVoice && this.options.stopTtsAudio) {
      await Promise.resolve(this.options.stopTtsAudio());
      audioStopped = true;
    }

    // 6. Suspend ONLY UI-interactive queue jobs; preserve passive build monitors & background watches.
    const queueResult = queue
      ? await queue.suspendUiJobsForTakeover(reason)
      : {
          suspendedUiJobIds: [],
          preservedPassiveJobIds: [],
          preservedBackgroundJobIds: [],
        };

    const preservedPassiveMonitors = [
      ...new Set([
        ...this.getPassiveMonitors().map((m) => m.id),
        ...queueResult.preservedPassiveJobIds,
      ]),
    ];

    const passiveAfterSet = new Set(preservedPassiveMonitors);
    let stoppedWrong = 0;
    for (const id of passiveBefore) {
      if (!passiveAfterSet.has(id)) stoppedWrong += 1;
    }
    this.wrongWorkStopped += stoppedWrong;

    this.pointerTakeovers += 1;
    const handsStopped = await handsHeld;

    return {
      command: "pointer_takeover",
      source,
      reason,
      audioStopped,
      suspendedUiJobs: queueResult.suspendedUiJobIds,
      invalidatedPendingInputs,
      discardedBindingIds,
      preservedPassiveMonitors,
      preservedBackgroundJobs: queueResult.preservedBackgroundJobIds,
      handsStopped,
      postTakeoverInputs: this.postTakeoverInputs,
      newUiDispatchesAfterTakeover: this.newUiDispatchesAfterTakeover,
      wrongWorkStopped: stoppedWrong,
      atMs,
    };
  }

  /**
   * Explicitly releases user pointer takeover when the user hands control back.
   * Previously invalidated clicks and bindings remain permanently discarded (never replayed).
   */
  releasePointerTakeover(): void {
    this.pointerTakeoverActive = false;
    this.pointerTakeoverSinceMs = null;
    this.options.agentQueue?.()?.resumeUiAfterTakeover?.();
    if (this.options.releaseHands) {
      void Promise.resolve()
        .then(() => this.options.releaseHands?.())
        .catch((error: unknown) => {
          console.warn("[control] her hands could not be given back after a takeover:", error);
        });
    }
  }

  /**
   * Control Plane 3: `cancel_task` (`"stop everything"`).
   * Synchronously aborts speculative work, queued & in-flight UI inputs, and active bindings
   * BEFORE awaiting async teardown, and returns an explicit receipt listing EVERY already-committed
   * side effect.
   */
  async cancelTask(reason = "user_cancel_task"): Promise<CancelTaskReceipt> {
    const atMs = this.nowMs();
    const safeReason = sanitizeText(reason, 140) || "user_cancel_task";

    // 1. ALL synchronous aborts & revocations run BEFORE any await barrier.
    if (this.activeHold?.isHeld()) {
      this.activeHold.settle("cancel_task");
    }

    this.options.speculativeCoordinator?.()?.abortActive(safeReason);

    const discardedPendingInputs: string[] = [];
    for (const [id, item] of this.pendingUiInputs.entries()) {
      item.record.status = "cancelled";
      item.controller.abort(safeReason);
      discardedPendingInputs.push(id);
    }
    this.pendingUiInputs.clear();
    for (const [id, item] of this.inFlightUiInputs.entries()) {
      item.record.status = "cancelled";
      item.controller.abort(safeReason);
      discardedPendingInputs.push(id);
    }

    const discardedBindingIds =
      this.options.bindingRegistry?.()?.revokeAllActive() ?? [];

    // 2. Async teardown (TTS stop, durable queue cancel, extra task cancellation).
    let audioStopped = false;
    if (this.options.stopTtsAudio) {
      await Promise.resolve(this.options.stopTtsAudio());
      audioStopped = true;
    }

    const queue = this.options.agentQueue?.() ?? null;
    const queueCancel = queue
      ? await queue.cancelAllPendingWithReceipt(safeReason)
      : { cancelledJobIds: [], committedSideEffects: [] };

    const extraTerminated = this.options.onCancelExtraTasks
      ? [...(await Promise.resolve(this.options.onCancelExtraTasks(safeReason)))]
      : [];

    const terminatedJobIds = [...new Set([...queueCancel.cancelledJobIds, ...extraTerminated])];

    // Combine and deduplicate all already-committed side effects from both controller and queue.
    const effectsById = new Map<string, CommittedSideEffectRecord>();
    for (const eff of this.committedSideEffects.values()) {
      effectsById.set(eff.effectId, { ...eff });
    }
    for (const eff of queueCancel.committedSideEffects) {
      effectsById.set(eff.effectId, { ...eff });
    }
    const committedSideEffects = [...effectsById.values()].sort(
      (a, b) => a.committedAtMs - b.committedAtMs,
    );

    const summary =
      committedSideEffects.length === 0
        ? `Stopped ${terminatedJobIds.length} pending job(s); no side effects had been committed.`
        : `Stopped ${terminatedJobIds.length} pending job(s). Already committed (${committedSideEffects.length}): ${committedSideEffects
            .map((e) => e.summary)
            .join("; ")}.`;

    this.taskCancellations += 1;

    return {
      command: "cancel_task",
      reason: safeReason,
      audioStopped,
      terminatedJobIds,
      discardedPendingInputs,
      discardedBindingIds,
      committedSideEffects,
      summary,
      atMs,
    };
  }

  /**
   * Dispatches a classified utterance or explicit control command to the matching isolated plane.
   * Returns `null` when an utterance is not a control command.
   */
  async dispatchUtterance(utterance: string): Promise<ControlDispatchReceipt | null> {
    const classified = classifyControlCommand(utterance);
    if (!classified) return null;
    return this.dispatchCommand(classified.kind, {
      reason: classified.matchedPhrase,
      alsoSilenceVoice: classified.alsoSilenceVoice,
      source: "voice_command",
    });
  }

  async dispatchCommand(
    kind: ControlCommandKind,
    options: {
      reason?: string;
      source?: PointerTakeoverSource;
      alsoSilenceVoice?: boolean;
    } = {},
  ): Promise<ControlDispatchReceipt> {
    switch (kind) {
      case "silence_voice":
        return this.silenceVoice(options.reason);
      case "pointer_takeover":
        return this.pointerTakeover(options.source ?? "explicit_api", {
          reason: options.reason,
          alsoSilenceVoice: options.alsoSilenceVoice,
        });
      case "cancel_task":
        return this.cancelTask(options.reason);
    }
  }

  getTelemetry(): ControlSeparationTelemetry {
    return {
      pointerTakeoverActive: this.pointerTakeoverActive,
      pointerTakeoverSinceMs: this.pointerTakeoverSinceMs,
      voiceSilences: this.voiceSilences,
      pointerTakeovers: this.pointerTakeovers,
      taskCancellations: this.taskCancellations,
      wrongWorkStopped: this.wrongWorkStopped,
      postTakeoverInputs: this.postTakeoverInputs,
      newUiDispatchesAfterTakeover: this.newUiDispatchesAfterTakeover,
      blockedPostTakeoverAttempts: this.blockedPostTakeoverAttempts,
      gameModeBlockedDispatches: this.gameModeBlockedDispatches,
      activePassiveMonitors: this.getPassiveMonitors().length,
      queuedUiInputs: this.pendingUiInputs.size,
      committedSideEffectsRecorded: this.committedSideEffects.size,
    };
  }
}
