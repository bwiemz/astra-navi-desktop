import type { ApprovalBudgetSnapshot } from "../../core/riskRules.ts";
import type {
  HoldEnd,
  PermissionRequest,
  PermissionRiskLevel,
  VoiceState,
} from "../../shared/ipc.ts";
import { GO_ON_WITH_DOWNLOAD, type ComingBrain } from "../../shared/brainDownload.ts";
import { ACTION_WORDS, QUESTION_WORDS } from "../../shared/plainWords.ts";
import { SENT, UNDO, type QuestionFacts } from "../../shared/questionFacts.ts";

/**
 * The parts of her window's conversation view that are plain reckoning, kept apart from
 * the page so they can be tested without one: the trail of steps in a reply, which
 * thing said belongs to which reply, the day lines of the log, and when an answer to an
 * approval question counts.
 */

// ---------- the steps she takes in a reply ----------

export interface Step {
  label: string;
  /** She did it; she is waiting to be allowed; the user allowed it; or it was not allowed. */
  kind: "did" | "asking" | "allowed" | "refused";
  /** The question this step is about, for a step that began as one. */
  question?: string;
  /** For a question not ended in a yes: the user said no, nobody answered, or he spoke over it. */
  refusal?: "said-no" | "not-answered" | "spoke-over";
  /** True once an allowed question's step carries the name of what she then did. */
  named?: boolean;
  /** True once the tool behind this step ended having done nothing. */
  didNotWork?: boolean;
}

/**
 * The words on the mark that says how a question ended. The mark is an element of its
 * own, drawn by the page; nothing in a step's label can make one.
 */
export function stepAnswer(step: Step): string | null {
  if (step.didNotWork === true) {
    return step.kind === "allowed" ? "Allowed, but didn't work" : "Didn't work";
  }
  if (step.kind === "allowed") return "You allowed it";
  if (step.kind !== "refused") return null;
  if (step.refusal === "spoke-over") return "Not approved: you spoke over the question";
  return step.refusal === "not-answered" ? "Not answered" : "You said no";
}

const TICKS_AND_CROSSES = /^[\s✓✔✕✖✗✘☑☒❌❎✅]+/u;
const BRACKETED_ENDING = /\s*[([{（【][^()[\]{}（）【】]*[)\]}）】]\s*$/u;
// "yes", "no" and "ok" are whole words here: "note", "now" and "okra" claim nothing.
const CLAIMS_AN_ANSWER =
  /\b(you|user|captain|owner)\b.*\b(allow\w*|approv\w*|permit\w*|agree\w*|said|say\w*|told|confirm\w*|accept\w*|grant\w*|ok|okay|yes|no)\b|\b(allowed|approved|permitted|authori[sz]ed|confirmed|granted|not answered|unanswered|didn['’]t work)\b/i;

/**
 * A step's label as it may be shown. Her tools name their own steps, and some of that
 * text comes from the model, so anything shaped like the marks the page itself draws is
 * taken off: a tick or cross in front, and an ending such as "(you allowed it)" or
 * "(didn't work)".
 */
export function cleanStepLabel(label: string): string {
  let text = label.replace(/\s+/g, " ").trim().replace(TICKS_AND_CROSSES, "");
  for (let i = 0; i < 4; i++) {
    const ending = BRACKETED_ENDING.exec(text);
    if (!ending || !CLAIMS_AN_ANSWER.test(ending[0])) break;
    text = text.slice(0, ending.index).trimEnd();
  }
  // The same claim without brackets, after a dash or a colon at the very end.
  text = text.replace(
    /\s*[-–—:,;]\s*(you|the user|captain)\s+(allowed|approved|said\s+(yes|no|ok)|agreed|confirmed)(\s+(it|this|that))?[.!]?$/i,
    "",
  );
  return text.slice(0, 200) || "A step";
}

/**
 * She asks before she does anything that needs asking, and only names the step once she
 * has been allowed. So a question always gets a step of its own: it is never laid over
 * a step that went before it, which was a different thing and needed no asking.
 */
export function stepAsked(steps: Step[], id: string, title: string): void {
  // "Run this command?" reads better in the trail without its question mark.
  steps.push({
    label: cleanStepLabel(title.replace(/\?\s*$/, "")),
    kind: "asking",
    question: id,
  });
}

/**
 * Records how a question ended, on the step that was made for it. `allowed` is how it
 * really ended, as her brain reports it; what was pressed in the window only tells a
 * no the user gave from one nobody gave. A yes pressed just as the reply was stopped
 * never reached her, so it is not shown as one. `reason` is her brain's word for how it closed:
 * "spoke-over", he talked over the question, which closed it unapproved; "said-no", the no was
 * his own, given wherever he gave it (another window, the daemon), not here.
 */
export function stepAnswered(
  steps: Step[],
  id: string,
  allowed: boolean,
  pressed: "allow" | "allow-session" | "deny" | undefined,
  reason?: "spoke-over" | "said-no",
): void {
  const step = steps.find((candidate) => candidate.question === id);
  if (!step || step.kind !== "asking") return;
  if (allowed) {
    step.kind = "allowed";
  } else {
    step.kind = "refused";
    step.refusal =
      reason === "spoke-over"
        ? "spoke-over"
        : reason === "said-no" || pressed === "deny"
          ? "said-no"
          : "not-answered";
  }
}

/**
 * A tool is about to run. Straight after a question was allowed, this is that same
 * step under its proper name, so the name replaces the question's and the mark of
 * having been allowed stays. Otherwise it is a step that needed no asking. Gives the
 * step, for `stepEnded` once the tool is done.
 */
export function stepDone(steps: Step[], label: string): Step {
  const allowed = steps.find((step) => step.kind === "allowed" && step.named !== true);
  if (allowed) {
    allowed.label = cleanStepLabel(label);
    allowed.named = true;
    return allowed;
  }
  const step: Step = { label: cleanStepLabel(label), kind: "did" };
  steps.push(step);
  return step;
}

/**
 * The tool behind `step` has ended, as her brain judged it. One that did nothing is marked so,
 * and its tick becomes a cross: a click that clicked nothing is no step done. True when the
 * step changed and the trail needs drawing again.
 */
export function stepEnded(step: Step | null, ok: boolean): boolean {
  if (ok || step === null || step.didNotWork === true) return false;
  if (step.kind !== "did" && step.kind !== "allowed") return false;
  step.didNotWork = true;
  return true;
}

// ---------- which thing said belongs to which reply ----------

export interface Said {
  text: string;
  at: number;
  /** The device it came from, for something sent from one of the user's other devices. */
  from?: string;
  /** For something typed in her window: which of the things typed it was, counted from 1. */
  typed?: number;
  /** What the recognizer wrote, when the words he taught changed `text`. */
  raw?: string;
}

/** Things said to her that she has not started answering yet, oldest first. */
export interface SaidWaiting {
  /** Typed or spoken at the PC. */
  here: Said[];
  /** Sent from another device. */
  away: Said[];
}

/** Where a reply came from: something said at the PC or from afar, or her own doing. */
export type Origin =
  | { kind: "here" }
  | { kind: "away"; from: string | null }
  | { kind: "herself" }
  | { kind: "correction" };

/** Something said at the PC is matched to her next reply only if that starts within this long. */
export const SAID_HERE_WAITS_MS = 2 * 60_000;
/** A message from another device can wait in line behind others, so it is kept longer. */
export const SAID_AWAY_WAITS_MS = 15 * 60_000;

function dropStale(queue: Said[], cutoff: number): void {
  while (queue[0] && queue[0].at < cutoff) queue.shift();
}

/**
 * Takes from the waiting lists what the reply now starting is an answer to. A reply to
 * another device takes only from that list, and one she starts herself (an event, or
 * putting her last answer right) takes nothing: what was typed at the PC meanwhile
 * still belongs to the reply that will answer it.
 */
export function takeSaid(
  waiting: SaidWaiting,
  turn: { initiated: boolean; away?: boolean; correction?: boolean },
  now: number,
): { said: string | null; origin: Origin; raw?: string } {
  dropStale(waiting.here, now - SAID_HERE_WAITS_MS);
  dropStale(waiting.away, now - SAID_AWAY_WAITS_MS);
  if (turn.correction === true) return { said: null, origin: { kind: "correction" } };
  if (turn.initiated) return { said: null, origin: { kind: "herself" } };
  if (turn.away === true) {
    const next = waiting.away.shift();
    return {
      said: next?.text ?? null,
      origin: { kind: "away", from: next?.from ?? null },
      ...(next?.raw === undefined ? {} : { raw: next.raw }),
    };
  }
  const next = waiting.here.shift();
  return {
    said: next?.text ?? null,
    origin: { kind: "here" },
    ...(next?.raw === undefined ? {} : { raw: next.raw }),
  };
}

/**
 * Her reply was stopped, and with it everything that was waiting behind it was dropped
 * unanswered. Those things are taken off the waiting lists, or the next reply would be
 * shown as the answer to one of them. The reply that was stopped took its own already.
 *
 * `typedTaken` is how many typed messages the app had received when it stopped her:
 * one typed since then is still on its way to her and will be answered, so it stays.
 * Everything else on the lists was put there by the app itself, before the stop.
 */
export function dropWaiting(waiting: SaidWaiting, typedTaken: number): void {
  waiting.here = waiting.here.filter((said) => said.typed !== undefined && said.typed > typedTaken);
  waiting.away = [];
}

/**
 * Her work was paused for his words from `heldSince`, and the pause has ended `how`. On
 * `words` what he said then was a work phrase for the held work, which no reply answers,
 * so it goes. On `edit` her brain answers his new words next. It dropped what was queued
 * before the pause, so only his words stay. Attached to her daemon, those queued messages
 * stay queued there and are answered after his edit, so his words go first and theirs
 * follow, each in their own order. Any other ending changes nothing.
 */
export function settleWaiting(
  waiting: SaidWaiting,
  how: HoldEnd,
  heldSince: number,
  attached = false,
): void {
  const during = (said: Said): boolean => said.at >= heldSince;
  const before = (said: Said): boolean => said.at < heldSince;
  if (how === "words") {
    waiting.here = waiting.here.filter(before);
    waiting.away = waiting.away.filter(before);
  } else if (how === "edit") {
    for (const list of ["here", "away"] as const) {
      const queued = attached ? waiting[list].filter(before) : [];
      waiting[list] = [...waiting[list].filter(during), ...queued];
    }
  }
}

/** The caption above a reply in the log: what was said, or why there is nothing to quote. */
export function saidCaption(
  said: string | null,
  origin: Origin,
): { text: string; from: string | null; isEvent: boolean } {
  switch (origin.kind) {
    case "correction":
      return { text: "She put her last answer right", from: null, isEvent: true };
    case "herself":
      return { text: "She spoke first", from: null, isEvent: true };
    case "away": {
      const from = `From ${origin.from ?? "another device"}`;
      return said === null
        ? { text: from, from: null, isEvent: true }
        : { text: said, from, isEvent: false };
    }
    case "here":
      return said === null
        ? { text: "Your message", from: null, isEvent: true }
        : { text: said, from: null, isEvent: false };
  }
}

/**
 * Whether a finished exchange has anything to put in the log. A message that was
 * stopped before she said or did anything is still kept: the user did say it.
 */
export function worthLogging(entry: {
  said: string | null;
  reply: string;
  steps: number;
  caution: string | null;
}): boolean {
  return entry.reply !== "" || entry.steps > 0 || entry.caution !== null || entry.said !== null;
}

// ---------- the day lines of the log ----------

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** The calendar day a moment falls on, in local time. Two moments share a day exactly when these match. */
export function dayKey(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/**
 * What a day is called as of `now`. This is worked out whenever the log is drawn, never
 * stored: the line that read "Today" last night is "Yesterday" this morning.
 */
export function dayLabel(key: string, now: number): string {
  if (key === dayKey(now)) return "Today";
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (key === dayKey(yesterday.getTime())) return "Yesterday";
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(year ?? 0, (month ?? 1) - 1, day ?? 1);
  return date.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** What the list of the log holds, as far as trimming it goes. */
export interface LogItemKind {
  kind: "day" | "said" | "other";
  /** The calendar day of the exchange a caption opens. */
  day?: string;
}

/**
 * Taking the oldest exchange off the top of the log: how many items go (a day line
 * above it, its caption, and what follows up to where the next exchange starts), and
 * the day to name above what is left when that would otherwise start without a day
 * line (the next exchange was on the same day, so it never had one of its own).
 */
export function trimOldest(items: readonly LogItemKind[]): {
  remove: number;
  dayLineFor: string | null;
} {
  let remove = 0;
  let pastCaption = false;
  for (const item of items) {
    if (pastCaption && item.kind !== "other") break;
    pastCaption ||= item.kind === "said";
    remove += 1;
  }
  const next = items[remove];
  return { remove, dayLineFor: next?.kind === "said" ? (next.day ?? null) : null };
}

// ---------- asking for something that may be overtaken ----------

/**
 * Tells the latest request from the ones it replaced. An answer that comes back after
 * a newer request was made, or after the whole thing was called off, is not to be used:
 * the history asked for before "forget" must not put back what was just erased.
 */
export class Latest {
  private current = 0;

  /** Starts a request; any still under way are overtaken. Returns its ticket. */
  begin(): number {
    this.current += 1;
    return this.current;
  }

  /** Overtakes whatever is under way, without starting anything. */
  callOff(): void {
    this.current += 1;
  }

  isLatest(ticket: number): boolean {
    return ticket === this.current;
  }
}

// ---------- an approval question ----------

export interface StatusPillState {
  /** `asking`: she waits for his answer; `setup`: her brain is on its way or loading. */
  kind:
    | "ready"
    | "listening"
    | "thinking"
    | "asking"
    | "setup"
    | "job"
    | "vram-yielded"
    | "quiet"
    | "hands-off";
  /** Short enough for the plate between the two buttons. */
  label: string;
  /** What the plate has no room for: said when he points at it. */
  more?: string;
  showStop: boolean;
}

/** How the status line words a long read of her brain's: "Still thinking (45%)". */
export function waitingLabel(label: string, progress: number | null): string {
  if (progress === null || !Number.isFinite(progress)) return label;
  return `${label} (${percentOf(progress)}%)`;
}

/** Whole percent, never ahead of the work. */
function percentOf(progress: number): number {
  return Math.floor(Math.min(1, Math.max(0, progress)) * 100);
}

/** Computes the always-visible avatar status pill from runtime senses, voice, and brain state. */
export function computeStatusPill(input: {
  handsOff: boolean;
  busy: boolean;
  activityLabel: string | null;
  voiceState: VoiceState;
  activeJobs: number;
  asleep: boolean;
  asleepFor: string | null;
  /** True while the user activated 1-click "Quiet 1h / Tuck" from the Controls Island. */
  quietMode?: boolean;
  /** True while her work waits for his words; she stays busy all the while. */
  held?: boolean;
  /** True while a question of hers waits for his answer. */
  asking?: boolean;
  /** Her brain while it is not ready yet: being downloaded, or loading. */
  setup?: BrainSetup | null;
}): StatusPillState {
  if (input.asking === true) {
    // Its own buttons are the way to end it.
    return { kind: "asking", label: "Waiting for you", showStop: false };
  }
  if (input.handsOff) {
    return {
      kind: "hands-off",
      label: "Hands off",
      showStop: input.busy || input.voiceState !== "off",
    };
  }
  if (input.held === true) {
    return { kind: "listening", label: "Paused, listening", showStop: true };
  }
  const { setup } = input;
  if (setup?.stage === "loading" || (setup?.stage === "downloading" && !setup.talksAlready)) {
    const { stage, progress, halted } = setup;
    return {
      kind: "setup",
      label:
        stage === "loading"
          ? "Waking up"
          : halted
            ? `Download ${halted}`
            : progress !== null && Number.isFinite(progress)
              ? `Getting ready ${percentOf(progress)}%`
              : "Getting ready",
      showStop: input.busy,
    };
  }
  if (input.busy) {
    return {
      kind: "thinking",
      label: input.activityLabel?.trim() || "Thinking",
      showStop: true,
    };
  }
  if (input.voiceState === "listening" || input.voiceState === "hearing" || input.voiceState === "transcribing" || input.voiceState === "starting") {
    const label =
      input.voiceState === "hearing"
        ? "Hearing you"
        : input.voiceState === "transcribing"
          ? "Writing it down"
          : input.voiceState === "starting"
            ? "Turning voice on"
            : "Listening";
    return { kind: "listening", label, showStop: true };
  }
  if (input.activeJobs > 0) {
    return {
      kind: "job",
      label: input.activeJobs === 1 ? "1 task running" : `${input.activeJobs} tasks running`,
      showStop: false,
    };
  }
  if (input.quietMode) {
    return {
      kind: "quiet",
      label: "Quiet for 1 hour",
      showStop: false,
    };
  }
  if (input.asleep) {
    return {
      kind: "vram-yielded",
      label: "Resting while you play",
      ...(input.asleepFor ? { more: `Resting while you play (${input.asleepFor})` } : {}),
      showStop: false,
    };
  }
  if (setup?.stage === "downloading" && setup.progress !== null) {
    const halted = setup.halted ? ` (${setup.halted})` : "";
    const more = `Ready. Her new brain is ${percentOf(setup.progress)}% here${halted}.`;
    return { kind: "ready", label: "Ready", more, showStop: false };
  }
  return { kind: "ready", label: "Ready", showStop: false };
}

/** Her brain while it is fetched or loads. "ready": it can answer. */
export interface BrainSetup extends Omit<ComingBrain, "label"> {
  stage: "downloading" | "loading" | "ready";
  label?: string;
}

export interface WakeUpGreetingView {
  visible: boolean;
  stage: "downloading" | "loading" | "ready";
  title: string;
  body: string;
  progressPercent: number | null;
  statusLine: string;
  /** The button that goes on with a download that waits. */
  goOn?: string;
}

/**
 * What the card above her says while her brain is downloaded or loads (`R-4a`). It is the only
 * place beside the plate at her feet that says so; it goes once he hides it or she has answered.
 */
export function computeWakeUpGreetingState(
  setup: BrainSetup | null,
  options: { dismissed?: boolean; hasReplied?: boolean } = {},
): WakeUpGreetingView {
  if (!setup || setup.talksAlready || options.dismissed || options.hasReplied) {
    return {
      visible: false,
      stage: setup?.stage ?? "ready",
      title: "",
      body: "",
      progressPercent: null,
      statusLine: "",
    };
  }
  if (setup.stage === "downloading") {
    const pct =
      setup.progress !== null && Number.isFinite(setup.progress) ? percentOf(setup.progress) : null;
    const part = setup.label?.trim() || "My brain";
    if (setup.halted) {
      return {
        visible: true,
        stage: "downloading",
        title: `The download of my brain ${setup.halted === "paused" ? "is paused" : "stopped"}`,
        body: "What is here of it is kept. I can answer you when all of it is here.",
        progressPercent: pct,
        statusLine: pct !== null ? `${part}: ${pct}%` : part,
        goOn: GO_ON_WITH_DOWNLOAD,
      };
    }
    return {
      visible: true,
      stage: "downloading",
      title: "Hi! I'm getting ready",
      body: "My brain is on its way to your PC. This happens once, and you can write to me when it is here.",
      progressPercent: pct,
      statusLine: pct !== null ? `${part}: ${pct}%` : part,
    };
  }
  if (setup.stage === "loading") {
    return {
      visible: true,
      stage: "loading",
      title: "I'm waking up",
      body: "Just a moment, then we can talk.",
      progressPercent: null,
      statusLine: "",
    };
  }
  return {
    visible: true,
    stage: "ready",
    title: "I'm awake!",
    body: "Click me to write to me, or press the microphone to talk.",
    progressPercent: 100,
    statusLine: "",
  };
}

export interface ClickThroughArbitrationInput {
  /** User explicitly locked Click-Through mode from tray or Controls Island. */
  userLock: boolean;
  /** PR #13 Window Perching cursor-dodge is actively yielding mouse events. */
  perchDodging: boolean;
  /** Floating transparent overlay vs opaque solid-docked window. */
  windowMode: "floating" | "solid-docked";
  /** Pointer currently lies inside a visible interactive DOM panel or control. */
  overInteractiveUi: boolean;
  /** Pointer currently hits the 5-capsule avatar silhouette. */
  overAvatarSilhouette: boolean;
  /** True when a 3D/2D avatar model is mounted on stage. */
  hasModel: boolean;
}

export interface ClickThroughArbitrationResult {
  ignore: boolean;
  forward: boolean;
  reason:
    | "user-lock"
    | "perch-dodge"
    | "solid-docked"
    | "ui-hit"
    | "silhouette-hit"
    | "empty-space";
}

/**
 * Single composed `setIgnoreMouseEvents` arbitrator (`A-3a` + PR #13 Window Perching).
 * Guarantees silhouette hover NEVER unlocks user Click-Through Lock and NEVER clobbers
 * active Window Perching cursor-dodge pass-through.
 */
export function computeComposedIgnoreMouseEvents(
  input: ClickThroughArbitrationInput,
): ClickThroughArbitrationResult {
  if (input.userLock) {
    return { ignore: true, forward: true, reason: "user-lock" };
  }
  if (input.perchDodging) {
    return { ignore: true, forward: true, reason: "perch-dodge" };
  }
  if (input.windowMode === "solid-docked") {
    return { ignore: false, forward: false, reason: "solid-docked" };
  }
  if (input.overInteractiveUi) {
    return { ignore: false, forward: false, reason: "ui-hit" };
  }
  if (input.hasModel && input.overAvatarSilhouette) {
    return { ignore: false, forward: false, reason: "silhouette-hit" };
  }
  return { ignore: true, forward: true, reason: "empty-space" };
}

/**
 * Whether a click or a key press may answer the question on show.
 *
 * Nothing counts in the first moment after a question appears: a click or key meant for
 * the one before it must not land on this one. A key press on a button only counts when
 * the button was reached after the question appeared, so Space or Enter on a button
 * that happened to hold the focus already can never answer it. And a pointer click only
 * counts when the button was pressed down after that first moment: a button held down
 * since the question before, and let go on this one, answers nothing.
 *
 * A yes also needs the whole question to have been on show: until the end of the command was
 * in view no yes counts, and the first moment is measured again from then on. A no always may.
 */
export function mayAnswer(attempt: {
  now: number;
  shownAt: number;
  guardMs: number;
  /** A pointer click on a button, Space or Enter on a focused button, or the Escape key. */
  by: "pointer" | "key-on-button" | "escape";
  /** When one of the question's buttons last took the focus; null if none has since it appeared. */
  buttonFocusedAt: number | null;
  /** When a pointer last went down on one of the question's buttons; null if none has since it appeared. */
  pointerDownAt: number | null;
  /** Optional risk level of the pending request. */
  risk?: PermissionRiskLevel;
  /** Optional button decision being attempted. */
  decision?: "allow" | "allow-session" | "deny";
  /** When the user last typed in the chat box, for high-impact typing guardrails. */
  lastTypedAt?: number | null;
  typingGuardMs?: number;
  /** True while the chat textarea is focused. */
  inputFocused?: boolean;
  /** Optional keyboard key name when `by === "key-on-button"`. */
  key?: string;
  /** When the end of the question came into view; null while it has not. Absent: at once. */
  readAt?: number | null;
}): boolean {
  let ready = attempt.shownAt;
  if (attempt.by !== "escape" && attempt.decision !== "deny" && attempt.readAt !== undefined) {
    if (attempt.readAt === null) return false;
    ready = Math.max(ready, attempt.readAt);
  }
  if (attempt.now - ready < attempt.guardMs) return false;
  if (attempt.by === "escape") return true;
  if (attempt.by === "key-on-button") {
    if (attempt.buttonFocusedAt === null || attempt.buttonFocusedAt < attempt.shownAt) {
      return false;
    }
    if (attempt.decision !== "deny") {
      if (attempt.inputFocused === true) return false;
      if (attempt.risk === "high-impact") {
        if (attempt.key === "Enter") return false;
        const guardWindow = attempt.typingGuardMs ?? 1500;
        if (
          attempt.lastTypedAt !== null &&
          attempt.lastTypedAt !== undefined &&
          attempt.now - attempt.lastTypedAt < guardWindow
        ) {
          return false;
        }
      }
    }
    return true;
  }
  return attempt.pointerDownAt !== null && attempt.pointerDownAt >= ready + attempt.guardMs;
}

// ---------- v6.1 4-Row ActionPreview Impact Card & Approval Budget Pause Card ----------

export interface ActionImpactCardView {
  readonly actionLabel: string;
  readonly exactTarget: string;
  readonly reversibilityBadge: string;
  readonly reversibilityTone: "snapshot" | "irreversible" | "read-only" | "warning";
  readonly reversibilityDetail: string;
  readonly blastRadiusSummary: string;
  readonly egressClass: string;
  readonly counterfactualTitle: string;
  readonly counterfactualDiffText: string | null;
  readonly declassification: {
    readonly eligible: boolean;
    readonly toolName: string;
    readonly exactTarget: string;
    readonly ttlMs: 120_000;
    readonly maxUses: 1;
    readonly buttonLabel: string;
  } | null;
}

const TRUST_TARGET_ONCE_LABEL = ACTION_WORDS.trustExactly;

/**
 * Projects any `PermissionRequest` (with or without a full backend `ActionPreview`) into a
 * structured 4-row confirmation card:
 * 1. Action & Exact Target
 * 2. Reversibility & Snapshot Badge
 * 3. Blast Radius (files, byte delta, egress class)
 * 4. Expandable Counterfactual Dry-Run Diff
 */
export function formatActionImpactCard(request: PermissionRequest): ActionImpactCardView {
  const preview = request.actionPreview;
  const card = preview?.impactCard;
  if (card) {
    const tone: ActionImpactCardView["reversibilityTone"] =
      card.reversible && card.snapshotAvailable
        ? "snapshot"
        : !card.reversible
          ? "irreversible"
          : card.snapshotBadge.toLowerCase().includes("read-only")
            ? "read-only"
            : "warning";

    const diffText = card.counterfactualDiff ?? request.diff ?? request.rawCommand ?? null;
    const counterfactualTitle = card.counterfactualSummary
      ? `Counterfactual dry-run: ${card.counterfactualSummary}`
      : card.counterfactualDiff || request.diff
        ? "View counterfactual dry-run diff"
        : request.rawCommand
          ? "View raw command preview"
          : "Counterfactual preview unavailable";

    const binding = card.declassificationBinding;
    const reversibilityDetail = card.snapshotAvailable
      ? "Automatic snapshot can restore modified local files."
      : !card.reversible
        ? "Cannot be undone automatically once executed."
        : card.snapshotBadge.toLowerCase().includes("read-only")
          ? "Inspects data without mutating state."
          : "No automatic snapshot available for this target.";

    return {
      actionLabel: card.actionLabel,
      exactTarget: card.exactTarget,
      reversibilityBadge: card.snapshotBadge,
      reversibilityTone: tone,
      reversibilityDetail,
      blastRadiusSummary: card.blastRadiusLabel,
      egressClass: card.egressClass,
      counterfactualTitle,
      counterfactualDiffText: diffText,
      declassification:
        binding &&
        binding.toolName.trim().length > 0 &&
        binding.normalizedTarget.trim().length > 0 &&
        !binding.normalizedTarget.includes("*")
          ? {
              eligible: true,
              toolName: binding.toolName,
              exactTarget: binding.normalizedTarget,
              ttlMs: 120_000,
              maxUses: 1,
              buttonLabel: TRUST_TARGET_ONCE_LABEL,
            }
          : null,
    };
  }

  const risk: PermissionRiskLevel = request.risk ?? (request.sensitive ? "high-impact" : "modify");
  const firstLine = (request.detail.split("\n")[0] ?? request.title).trim().slice(0, 180);
  const reversibilityTone: ActionImpactCardView["reversibilityTone"] =
    risk === "read-only" ? "read-only" : risk === "high-impact" ? "irreversible" : "warning";
  const reversibilityBadge =
    risk === "read-only"
      ? "Read-only (no state change)"
      : risk === "high-impact"
        ? "Irreversible"
        : "Undo snapshot unavailable";
  const diffText = request.diff ?? request.rawCommand ?? null;
  const counterfactualTitle = request.diff
    ? "Counterfactual file diff"
    : request.rawCommand
      ? "View raw command preview"
      : "Counterfactual preview unavailable";
  const egressClass = request.toolName?.startsWith("webmcp:")
    ? "browser_origin"
    : request.toolName === "remote"
      ? "remote_ssh"
      : "local_only";

  return {
    actionLabel: request.title.replace(/\?\s*$/, ""),
    exactTarget: firstLine || "(target specified in details)",
    reversibilityBadge,
    reversibilityTone,
    reversibilityDetail:
      risk === "high-impact"
        ? "This action cannot be undone automatically once executed."
        : risk === "read-only"
          ? "Inspects data without mutating local files or external state."
          : "Review the target details below before allowing.",
    blastRadiusSummary: `Target scope shown below · Egress: ${egressClass}`,
    egressClass,
    counterfactualTitle,
    counterfactualDiffText: diffText,
    declassification:
      request.toolName &&
      !request.sensitive &&
      firstLine.length > 0 &&
      !firstLine.includes("*")
        ? {
            eligible: true,
            toolName: request.toolName,
            exactTarget: firstLine,
            ttlMs: 120_000,
            maxUses: 1,
            buttonLabel: TRUST_TARGET_ONCE_LABEL,
          }
        : null,
  };
}

/**
 * What a question says about itself. One that came without the checker's facts (a daemon of an
 * older version put it) gets none guessed: what is not known is said to be, and counts as the
 * worse of the two.
 */
export function questionFactsOf(request: PermissionRequest): QuestionFacts {
  if (request.facts) return request.facts;
  const target = (request.detail.split("\n")[0] ?? "").trim();
  const command = request.rawCommand ?? null;
  const text = command ?? request.detail;
  return {
    version: 1,
    title: request.title,
    herWords: null,
    touches: { text: command === null && target ? target : "I can't tell.", places: [], count: null },
    undo: { ...UNDO.unknown, detail: null },
    sent: { ...SENT.unknown, hosts: [] },
    exact: {
      kind: text.trim() === "" ? "none" : command === null ? "change" : "command",
      label: command === null ? QUESTION_WORDS.exactChange : QUESTION_WORDS.exactCommand,
      text,
    },
    pcOnly: true,
    pcOnlyReason: null,
    // `note` says why it is asked; `sensitive` alone does not tell a private place from a risky one.
    privateData: false,
    warnings: [],
  };
}

export interface ApprovalBudgetPauseCardView {
  readonly title: string;
  readonly detail: string;
  readonly turnCounter: string;
  readonly episodeCounter: string;
}

/**
 * Formats the single calm summary card rendered when the deterministic per-turn / per-episode
 * approval budget circuit breaker halts an untrusted escalation flood.
 */
export function formatApprovalBudgetPauseCard(
  summary: ApprovalBudgetSnapshot,
): ApprovalBudgetPauseCardView {
  const title = "I stopped asking";
  const turnCounter = `${summary.turnEscalations}/${summary.maxPerTurn} this turn`;
  const episodeCounter = `${summary.episodeEscalations}/${summary.maxPerEpisode} this episode`;
  const detail =
    "Something I read from outside led to one question after another, so I ran nothing more. " +
    "Nothing from outside can undo this. Start a fresh topic, or send me a message when you are ready.";
  return {
    title,
    detail,
    turnCounter,
    episodeCounter,
  };
}
