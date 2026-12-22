import { performance } from "node:perf_hooks";
import { listApps, openApp, rankApps, type DesktopApp } from "./apps.ts";
import type { FollowUpReading } from "./fastFollowUps.ts";
import type {
  MissionInboxActionContext,
  MissionInboxActResult,
  MissionInboxSource,
  WhereWereWeReport,
} from "./missionInbox.ts";
import { TOOLS, toolVerdict } from "./permissions.ts";
import type { ShmemControlPlane } from "./platform/nativeSubstrate.ts";
import {
  APP_ALIAS_QUERIES,
  NO_TIMER_RUNNING,
  TIMERS_NAMED_IN_QUESTION,
  TIMERS_UNAVAILABLE,
  amendExtend,
  amendedFromWords,
  cleanUtterance,
  describeTimerSpecs,
  extendTooLongReply,
  parseFastVoiceCommand,
  planTimerCommand,
  previewTimerPlan,
  timerName,
  timerPlanSucceeds,
  whichTimerQuestion,
} from "./fastVoiceCommands/commandParsing.ts";
import {
  FAST_VOICE_EARCON_SAMPLE_RATE,
  FastVoiceTimerManager,
  formatDurationWords,
  getFastVoiceEarcon,
  timersNamed,
  warmFastVoiceEarcons,
} from "./fastVoiceCommands/earconsAndTimers.ts";
import {
  classifyVoiceCommandOwnershipImpl,
  handleVoiceBargeInImpl,
  isExplicitReflexHaltUtteranceImpl,
} from "./fastVoiceCommands/ownershipAndBargeIn.ts";
import {
  TIMER_RANGE_WORDS,
  UNCLEAR_CORRECTION_REPLY,
  readTimeValue,
  spokenTimeUnit,
  timerInRange,
} from "./fastVoiceCommands/timerParser.ts";
import type {
  ActiveVoiceTimer,
  EarconKind,
  FastVoiceAudioFrame,
  FastVoiceCommandContext,
  FastVoiceCommandKind,
  FastVoiceCommandResult,
  FastVoiceLatencyTelemetry,
  FastVoiceMarks,
  FastVoiceTimerClarifyReason,
  FastVoiceTimerManagerOptions,
  FastVoiceTimerPlan,
  FastVoiceTimerSpec,
  MarkLabel,
  ParsedFastVoiceCommand,
  PreRenderedEarcon,
  TimerUnit,
  VoiceActingMode,
  VoiceBargeInDecision,
  VoiceCommandClassifiableInput,
  VoiceCommandOwner,
  VoiceCommandOwnershipClassification,
  WatchAnswer,
  WatchCandidate,
} from "./fastVoiceCommands/types.ts";

/**
 * Zero-LLM deterministic local fast-path matcher and executor for everyday voice commands.
 * Timer parsing recognizes correction phrases such as "actually make that", "no", and "I mean".
 */

export {
  FAST_VOICE_EARCON_SAMPLE_RATE,
  FastVoiceTimerManager,
  TIMER_RANGE_WORDS,
  TIMERS_NAMED_IN_QUESTION,
  UNCLEAR_CORRECTION_REPLY,
  cleanUtterance,
  extendTooLongReply,
  formatDurationWords,
  getFastVoiceEarcon,
  parseFastVoiceCommand,
  readTimeValue,
  spokenTimeUnit,
  timerInRange,
  timerName,
  timersNamed,
  warmFastVoiceEarcons,
  whichTimerQuestion,
};

export type {
  ActiveVoiceTimer,
  EarconKind,
  FastVoiceAudioFrame,
  FastVoiceCommandContext,
  FastVoiceCommandKind,
  FastVoiceCommandResult,
  FastVoiceLatencyTelemetry,
  FastVoiceMarks,
  FastVoiceTimerClarifyReason,
  FastVoiceTimerManagerOptions,
  FastVoiceTimerPlan,
  FastVoiceTimerSpec,
  MarkLabel,
  ParsedFastVoiceCommand,
  PreRenderedEarcon,
  TimerUnit,
  VoiceActingMode,
  VoiceBargeInDecision,
  VoiceCommandClassifiableInput,
  VoiceCommandOwner,
  VoiceCommandOwnershipClassification,
  WatchAnswer,
  WatchCandidate,
};

/** Single canonical voice command ownership classification shared across desktop and daemon. */
export function classifyVoiceCommandOwnership(
  cmd: VoiceCommandClassifiableInput,
): VoiceCommandOwnershipClassification {
  return classifyVoiceCommandOwnershipImpl(cmd);
}

/** True when a spoken utterance is an explicit halt (*"stop" / "pause" / "hands off"*). */
export function isExplicitReflexHaltUtterance(utterance: string | undefined): boolean {
  return isExplicitReflexHaltUtteranceImpl(utterance);
}

/** Mode-aware < 20 ms voice barge-in decision and halt handler. */
export function handleVoiceBargeIn(input: {
  actingMode: VoiceActingMode;
  utterance?: string;
  shmemControlPlane?: ShmemControlPlane | null;
  stopSpeaking?: () => void;
  releaseLease?: (reason: "voice_stop") => void;
  nowMs?: () => number;
}): VoiceBargeInDecision {
  return handleVoiceBargeInImpl(input);
}

// ---------- Cached installed-apps lookup for sub-millisecond voice app launches ----------

const APP_CACHE_TTL_MS = 60_000;
let cachedApps: { apps: DesktopApp[]; atMs: number } | null = null;

async function getInstalledApps(
  customListApps?: () => Promise<DesktopApp[]>,
): Promise<DesktopApp[]> {
  if (customListApps) return customListApps();
  const now = Date.now();
  if (cachedApps && now - cachedApps.atMs < APP_CACHE_TTL_MS) {
    return cachedApps.apps;
  }
  const apps = await listApps();
  cachedApps = { apps, atMs: now };
  return apps;
}

/** Pre-warms the installed application catalog cache for zero-disk-scan voice launches. */
export async function warmFastVoiceAppIndex(
  customListApps?: () => Promise<DesktopApp[]>,
): Promise<DesktopApp[]> {
  const apps = await (customListApps ?? listApps)();
  if (!customListApps) {
    cachedApps = { apps, atMs: Date.now() };
  }
  return apps;
}

function resolveBestDesktopApp(apps: readonly DesktopApp[], query: string): DesktopApp | null {
  const normalized = query.trim().toLowerCase();
  const candidates = APP_ALIAS_QUERIES[normalized] ?? [query];
  for (const candidate of candidates) {
    const ranked = rankApps(apps, candidate, 1);
    if (ranked[0]) return ranked[0];
  }
  return null;
}

// ---------- Telemetry ring buffer ----------

const MAX_TELEMETRY_RECORDS = 200;
const recentTelemetry: FastVoiceLatencyTelemetry[] = [];

export function getFastVoiceTelemetry(): readonly FastVoiceLatencyTelemetry[] {
  return [...recentTelemetry];
}

export function clearFastVoiceTelemetry(): void {
  recentTelemetry.length = 0;
}

function recordTelemetry(
  entry: FastVoiceLatencyTelemetry,
  sink?: (telemetry: FastVoiceLatencyTelemetry) => void,
): void {
  recentTelemetry.push(entry);
  if (recentTelemetry.length > MAX_TELEMETRY_RECORDS) {
    recentTelemetry.shift();
  }
  try {
    sink?.(entry);
  } catch (error) {
    console.warn("[fast-voice] telemetry callback failed:", error);
  }
}

// ---------- "What are you watching?" and "stop watching" ----------

const WATCH_UNAVAILABLE_REPLY = "I can't check that right now.";

/** `A or B`, or `A, B or C`. */
function orList(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** The one order a spoken name means: its whole title, else one whole word of it. */
function orderNamed(
  orders: readonly { id: string; title: string }[],
  target: string,
): { id: string; title: string } | null {
  const wanted = target.toLowerCase();
  const whole = orders.filter((o) => o.title.toLowerCase() === wanted);
  if (whole.length === 1) return whole[0] ?? null;
  if (whole.length > 1) return null;
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = new RegExp(`(?<![\\w])${escaped}(?![\\w])`, "i");
  const partial = orders.filter((o) => word.test(o.title));
  return partial.length === 1 ? (partial[0] ?? null) : null;
}

/**
 * Answers a watch command from the supervisor and the standing orders, never the brain. With
 * `dryRun` the reply is worked out from the lists alone and nothing is cancelled. Null when
 * "stop watching" names nothing of hers, or there is nothing of hers to stop: she can also
 * keep an eye on the screen, so the brain has it. `answer`: his answer to her "Which one: …?",
 * carried out by the stored id. `candidates`: what her own "Which one: …?" named, in order.
 */
async function runWatchCommand(
  parsed: Extract<ParsedFastVoiceCommand, { kind: "watch" }>,
  ctx: FastVoiceCommandContext,
  dryRun: boolean,
  answer?: WatchAnswer,
): Promise<{ reply: string; ok: boolean; candidates?: WatchCandidate[] } | null> {
  const refused = (reply: string) => ({ reply, ok: false });
  const supervisor = ctx.buildWatch;
  if (!supervisor) return refused(WATCH_UNAVAILABLE_REPLY);
  const orders = ctx.standingOrders?.list() ?? [];

  if (parsed.subcommand === "list") {
    const building = supervisor.describe();
    const titles = orders.map((o) => o.title).join(", ");
    const hasBuilds = supervisor.list().some((w) => w.status !== "ended");
    if (!hasBuilds && orders.length === 0) {
      return { reply: "I'm not watching any builds or standing orders.", ok: true };
    }
    if (orders.length === 0) return { reply: building, ok: true };
    const orderLine = `I'm ${hasBuilds ? "also " : ""}keeping watch on: ${titles}.`;
    return { reply: hasBuilds ? `${building} ${orderLine}` : orderLine, ok: true };
  }

  const builds = supervisor.list().filter((w) => w.status !== "ended");
  const stoppedBuild = (name: string) => `Stopped watching the ${name} build.`;
  const stopOrder = async (order: { id: string; title: string }) => {
    if (!dryRun) await ctx.standingOrders?.cancel(order.id);
    return { reply: `Stopped keeping watch on ${order.title}.`, ok: true };
  };
  const whichOne = (candidates: WatchCandidate[]) => ({
    reply: `Which one: ${orList(candidates.map((c) => c.name))}?`,
    ok: true,
    candidates,
  });

  if (answer !== undefined) {
    if (answer.action === "leave") return { reply: "Okay, I'm still watching them.", ok: true };
    if (answer.action === "ask") return whichOne(answer.candidates);
    // Re-checked by id first: one that ended since she asked is said so, and nothing else is tried.
    const { candidate } = answer;
    if (candidate.type === "build") {
      const build = builds.find((w) => w.id === candidate.id);
      if (!build) return refused(`I'm no longer watching the ${candidate.name} build.`);
      if (!dryRun) await supervisor.cancel(build.id);
      return { reply: stoppedBuild(build.projectName), ok: true };
    }
    const order = orders.find((o) => o.id === candidate.id);
    return order ? stopOrder(order) : refused(`I'm no longer keeping watch on ${candidate.name}.`);
  }

  if (parsed.target === null) {
    const total = builds.length + orders.length;
    if (total === 0) return null;
    if (total > 1) {
      return whichOne([
        ...builds.map((w) => ({ id: w.id, name: w.projectName, type: "build" as const })),
        ...orders.map((o) => ({ id: o.id, name: o.title, type: "order" as const })),
      ]);
    }
    const [build] = builds;
    if (build) {
      if (!dryRun) await supervisor.cancel(build.id);
      return { reply: stoppedBuild(build.projectName), ok: true };
    }
    const [order] = orders;
    return order ? stopOrder(order) : null;
  }

  const target = parsed.target;
  if (dryRun) {
    const build = builds.find((w) => w.projectName.toLowerCase() === target.toLowerCase());
    if (build) return { reply: stoppedBuild(build.projectName), ok: true };
  } else {
    const outcome = await supervisor.cancel(target);
    if (outcome.ok) {
      return { reply: stoppedBuild(outcome.commitment.subject.projectName), ok: true };
    }
    if (outcome.reason === "ambiguous") {
      return { reply: `Which one: ${orList(outcome.names)}?`, ok: true };
    }
  }
  const order = orderNamed(orders, target);
  return order ? stopOrder(order) : null;
}

/**
 * Whether a locked screen forbids `parsed` when it comes from `source`. The lock guards the PC's
 * own microphone and routes. A paired phone signs in on its own and is how she is used away from
 * a locked desk, so it keeps working, except that it may not turn hands-off mode off.
 *
 * The daemon passes "phone" for the station's paired-device route and for `chat.send` with
 * `away: true`. That flag is the IPC client's own claim, but only a signed-in local process can
 * send it, and one already runs as the user: the lock stops whoever is at the PC, not IPC.
 */
function forbiddenWhileLocked(
  parsed: ParsedFastVoiceCommand,
  source: MissionInboxSource | undefined,
): boolean {
  if (source === "phone") return parsed.kind === "hands_off" && !parsed.enabled;
  return !classifyVoiceCommandOwnership(parsed).allowedWhenScreenLocked;
}

/**
 * Whether `cmd` may act on words that could be her own read-out heard back: only a command that
 * makes her do less (allowed on a locked screen) or only reads. Derived from the one ownership
 * classification, never a list kept by hand, so a new command is refused until it is classified.
 */
export function actsOverReadOut(cmd: VoiceCommandClassifiableInput): boolean {
  const { allowedWhenScreenLocked, mutating } = classifyVoiceCommandOwnership(cmd);
  return allowedWhenScreenLocked || !mutating;
}

/** How every lock-screen refusal reply ends, live or dry run. */
const LOCK_SCREEN_REFUSAL_END = " while the screen is locked.";

/** Whether a fast reply is the refusal of a command not allowed on a locked screen. */
export function isLockScreenRefusal(reply: string): boolean {
  return reply.endsWith(LOCK_SCREEN_REFUSAL_END);
}

/**
 * How a refusal on the lock screen names the command: as an action ("Cannot unmute while ...")
 * and, for a dry-run preview, as a gerund ("Would refuse unmuting while ...").
 */
function lockedRefusalWording(parsed: ParsedFastVoiceCommand): { action: string; gerund: string } {
  switch (parsed.kind) {
    case "timer":
      return { action: "use timers", gerund: "using timers" };
    case "undo":
      return { action: "undo the last action", gerund: "undoing the last action" };
    case "task_status":
      return { action: "read out task status", gerund: "reading out task status" };
    case "app_launch":
      return { action: "open apps", gerund: "opening apps" };
    case "mute":
      return parsed.muted
        ? { action: "mute", gerund: "muting" }
        : { action: "unmute", gerund: "unmuting" };
    case "hands_off":
      return parsed.enabled
        ? { action: "enable hands-off mode", gerund: "enabling hands-off mode" }
        : { action: "disable hands-off mode", gerund: "disabling hands-off mode" };
    case "stop":
      return { action: "stop", gerund: "stopping" };
    case "watch":
      return parsed.subcommand === "list"
        ? { action: "read out what I'm watching", gerund: "reading out what I'm watching" }
        : { action: "stop a watch", gerund: "stopping a watch" };
    case "mark_selection":
      return { action: "mark things", gerund: "marking things" };
    case "forget_marks":
      return { action: "forget marks", gerund: "forgetting marks" };
    case "reanchor_marks":
      return { action: "re-anchor marks", gerund: "re-anchoring marks" };
  }
}

// ---------- Main zero-LLM fast-path handler ----------

/**
 * Matches and executes everyday voice commands locally BEFORE any LLM call.
 * Emits a pre-rendered PCM16 earcon cue synchronously so EOS -> first meaningful sound
 * stays instant (even under active Game Mode + CPU contention) and records exact latency telemetry.
 */
export async function tryHandleFastVoiceCommand(
  utterance: string,
  ctx: FastVoiceCommandContext = {},
): Promise<FastVoiceCommandResult> {
  const clock = ctx.nowMs ?? (() => performance.now());
  const eosAtMs = ctx.eosAtMs ?? clock();

  const explicit = parseFastVoiceCommand(utterance);
  // A bare follow-up ("make that fifteen") parses to nothing, and "give it 5 more minutes" names
  // no timer. Just after a fast timer action, the memory reads both as that timer, by its id.
  // While her "which one?" is open, it reads his answer ("the pasta one") the same way.
  const implicitExtend =
    explicit?.kind === "timer" && explicit.subcommand === "extend" && explicit.implicit;
  // Over a read-out the memory is not read: those words may be hers, not his.
  const reading =
    ctx.overReadOut !== true && (explicit === null || implicitExtend)
      ? (ctx.followUps?.read(utterance, ctx.timers ?? null) ?? null)
      : null;
  const parsed = reading?.parsed ?? explicit;
  // Nothing else acts over a read-out, and the memory neither learns from it nor drops a question.
  if (ctx.overReadOut === true && (parsed === null || !actsOverReadOut(parsed))) {
    return { matched: false };
  }
  const result: FastVoiceCommandResult = parsed
    ? await runFastVoiceCommand(parsed, reading, ctx, clock, eosAtMs)
    : { matched: false };
  if (ctx.overReadOut === true) return result;
  if (result.matched && parsed) {
    ctx.followUps?.noteOutcome(result, reading, ctx.dryRun === true, { parsed, utterance });
  } else if (ctx.dryRun !== true) {
    // Words that are no answer drop her open question and go on as today; a binding stays.
    ctx.followUps?.dropQuestion();
  }
  return result;
}

/** Said where his marks are not kept: the phone, or her daemon's own voice. */
export const MARKS_ONLY_AT_PC = "I can only work with your marks at your PC.";
const MARKS_UNREACHABLE = "I couldn't reach your marks just now.";

type MarksCommand = Extract<
  ParsedFastVoiceCommand,
  { kind: "mark_selection" | "forget_marks" | "reanchor_marks" }
>;

function marksPreview(parsed: MarksCommand): string {
  const which = (w: MarkLabel | "both"): string => (w === "both" ? "both marks" : w);
  switch (parsed.kind) {
    case "mark_selection":
      return parsed.label === null
        ? "mark what you selected"
        : `mark what you selected as ${parsed.label}`;
    case "forget_marks":
      return `forget ${which(parsed.which)}`;
    case "reanchor_marks":
      return `re-anchor ${which(parsed.which)}`;
  }
}

/** A capture says nothing here: her line about it comes with the marks, as a read-out. */
async function runMarksCommand(
  parsed: MarksCommand,
  marks: FastVoiceMarks,
): Promise<{ ok: boolean; reply: string }> {
  try {
    switch (parsed.kind) {
      case "mark_selection":
        await marks.capture(parsed.label);
        return { ok: true, reply: "" };
      case "forget_marks":
        return { ok: true, reply: await marks.forget(parsed.which) };
      case "reanchor_marks":
        return { ok: true, reply: await marks.reanchor(parsed.which) };
    }
  } catch {
    return { ok: false, reply: MARKS_UNREACHABLE };
  }
}

/**
 * Carries out one command: as parsed, or as the memory read a follow-up (`reading`), in which
 * case it is gated as the command it stands for and its plan names the timer by id.
 */
async function runFastVoiceCommand(
  parsed: ParsedFastVoiceCommand,
  reading: FollowUpReading | null,
  ctx: FastVoiceCommandContext,
  clock: () => number,
  eosAtMs: number,
): Promise<FastVoiceCommandResult> {
  const matchedAtMs = clock();

  const gameState = ctx.getGameState
    ? ctx.getGameState()
    : (() => {
        const cur = ctx.gameWatch?.current() ?? null;
        return { active: cur !== null, name: cur?.game ?? null };
      })();

  let firstSoundAtMs = matchedAtMs;
  const emitCue = (kind: EarconKind): FastVoiceAudioFrame => {
    const earcon = getFastVoiceEarcon(kind);
    firstSoundAtMs = clock();
    const frame: FastVoiceAudioFrame = {
      earcon: kind,
      sampleRate: earcon.sampleRate,
      channels: 1,
      pcm16le: earcon.pcm16le,
      samples: earcon.samples,
      emittedAtMs: firstSoundAtMs,
    };
    try {
      ctx.onAudioFrame?.(frame);
    } catch (error) {
      console.warn("[fast-voice] onAudioFrame listener failed:", error);
    }
    return frame;
  };

  const dispatchShortPhrase = (reply: string, earcon: EarconKind): void => {
    if (!ctx.speakShortPhrase || !reply.trim()) return;
    try {
      const maybePromise = ctx.speakShortPhrase(reply, earcon);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Short-phrase TTS failure never blocks or breaks fast command execution.
    }
  };

  const buildTelemetry = (executedAtMs: number): FastVoiceLatencyTelemetry => {
    const entry: FastVoiceLatencyTelemetry = {
      commandKind: parsed.kind,
      eosAtMs,
      matchedAtMs,
      executedAtMs,
      firstSoundAtMs,
      eosToFirstSoundMs: Math.max(0, firstSoundAtMs - eosAtMs),
      gameActive: gameState.active,
      gameName: gameState.name,
    };
    recordTelemetry(entry, ctx.onTelemetry);
    return entry;
  };

  const dryRun = ctx.dryRun === true;

  // --- LOCK SCREEN --- Fail closed, by the same rule `voiceControl.ts` applies before it runs or
  // forwards a command. It is enforced here too because the daemon's routes (`voice.fastCommand`,
  // spoken `chat.send`, the phone) and `DaemonVoice` reach this function with no gate of their own.
  if (ctx.isScreenLocked?.() === true && forbiddenWhileLocked(parsed, ctx.source)) {
    const audioFrame = emitCue("stopped");
    const executedAtMs = clock();
    const { action, gerund } = lockedRefusalWording(parsed);
    const reply = dryRun
      ? `[Dry-run preview] Would refuse ${gerund}${LOCK_SCREEN_REFUSAL_END}`
      : `Cannot ${action}${LOCK_SCREEN_REFUSAL_END}`;
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: false,
      commandKind: parsed.kind,
      reply,
      earcon: "stopped",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
    };
  }

  // --- 0. HANDS-OFF ---
  if (parsed.kind === "hands_off") {
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = parsed.enabled
        ? "[Dry-run preview] Would enable hands-off mode."
        : "[Dry-run preview] Would disable hands-off mode.";
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "hands_off",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
        handsOff: parsed.enabled,
      };
    }
    if (!ctx.setHandsOff) {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = "Hands-off control is not available right now.";
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "hands_off",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
      };
    }
    const earconKind: EarconKind = parsed.enabled ? "stopped" : "confirm";
    if (parsed.enabled && ctx.shmemControlPlane) {
      ctx.shmemControlPlane.triggerVoiceBargeIn(
        ctx.actingMode === "acting_game_reflex" ? "game_reflex" : "desktop",
        true,
      );
      ctx.releaseLease?.("voice_stop");
    }
    const audioFrame = emitCue(earconKind);
    await ctx.setHandsOff(parsed.enabled);
    const executedAtMs = clock();
    const reply = parsed.enabled ? "Hands-off mode enabled." : "Hands-off mode disabled.";
    dispatchShortPhrase(reply, earconKind);
    return {
      matched: true,
      ok: true,
      commandKind: "hands_off",
      reply,
      earcon: earconKind,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      handsOff: parsed.enabled,
    };
  }

  // --- 1. TIMERS ---
  if (parsed.kind === "timer") {
    // Resolved once, against the timers running now: the preview and the live path act on it alike.
    // A follow-up the memory read comes with its plan, made by the bound timer's id.
    const plan = reading?.plan ?? planTimerCommand(parsed, ctx.timers ?? null);
    if (plan.action === "fall_through") {
      return { matched: false };
    }
    const clarifying = plan.action === "ask" ? { needsClarification: true } : {};
    const candidates =
      plan.action === "ask" && ctx.timers
        ? {
            activeTimers: ctx.timers.listActive().filter((t) => plan.candidateIds.includes(t.id)),
          }
        : {};

    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = `[Dry-run preview] Would ${previewTimerPlan(plan, ctx.timers ?? null)}`;
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: timerPlanSucceeds(plan),
        commandKind: "timer",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
        timerPlan: plan,
        ...clarifying,
        ...candidates,
      };
    }

    // A question, a refusal or "neither": say it, change nothing (it needs no timer service).
    if (plan.action === "ask" || plan.action === "decline" || plan.action === "leave") {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      dispatchShortPhrase(plan.reply, "status");
      return {
        matched: true,
        ok: timerPlanSucceeds(plan),
        commandKind: "timer",
        reply: plan.reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        timerPlan: plan,
        ...clarifying,
        ...candidates,
      };
    }

    const timers = ctx.timers;
    if (!timers || plan.action === "unavailable") {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = TIMERS_UNAVAILABLE;
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "timer",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        timerPlan: plan,
      };
    }

    if (plan.action === "set") {
      // Schedule immediately in memory and emit instant earcon BEFORE waiting on disk fsync.
      const created = plan.timers.map((spec) => timers.setTimer(spec.durationMs, spec.label));
      const audioFrame = emitCue("timer_set");
      const executedAtMs = clock();
      const [timer] = created;
      const reply =
        created.length === 1 && timer
          ? `Timer set for ${formatDurationWords(timer.durationMs)}${timer.label === "timer" ? "" : ` for ${timer.label}`}.`
          : `${created.length} timers set: ${describeTimerSpecs(created)}.`;
      dispatchShortPhrase(reply, "timer_set");
      const telemetry = buildTelemetry(executedAtMs);
      // Ensure durable write completes before the caller's promise settles.
      await timers.flush();
      return {
        matched: true,
        ok: true,
        commandKind: "timer",
        reply,
        earcon: "timer_set",
        audioFrame,
        telemetry,
        ...(timer ? { timer } : {}),
        createdTimers: created,
        timerPlan: plan,
      };
    }

    if (plan.action === "extend" || plan.action === "replace" || plan.action === "amend_extend") {
      const updated =
        plan.action === "extend"
          ? timers.extendTimer(plan.timerId, plan.addMs)
          : plan.action === "replace"
            ? timers.replaceTimer(plan.timerId, plan.durationMs)
            : amendExtend(timers, plan);
      const earconKind: EarconKind = updated ? "timer_set" : "status";
      const audioFrame = emitCue(earconKind);
      const executedAtMs = clock();
      const name = timerName(plan.label);
      const left = updated ? `${formatDurationWords(timers.remainingMsOf(updated))} left.` : "";
      const reply = !updated
        ? `${name.charAt(0).toUpperCase()}${name.slice(1)} has already finished.`
        : plan.action === "extend"
          ? `Added ${formatDurationWords(plan.addMs)} to ${name}. ${left}`
          : plan.action === "replace"
            ? `Changed ${name} to ${formatDurationWords(updated.durationMs)}.`
            : `Added ${formatDurationWords(plan.addMs)} to ${name}, not ${amendedFromWords(plan)}. ${left}`;
      dispatchShortPhrase(reply, earconKind);
      const telemetry = buildTelemetry(executedAtMs);
      await timers.flush();
      return {
        matched: true,
        ok: updated !== null,
        commandKind: "timer",
        reply,
        earcon: earconKind,
        audioFrame,
        telemetry,
        ...(updated ? { timer: updated } : {}),
        timerPlan: plan,
      };
    }

    if (plan.action === "cancel") {
      const cancelled = timers.cancelTimersById(plan.timerIds);
      const earconKind: EarconKind = cancelled.length > 0 ? "stopped" : "status";
      const audioFrame = emitCue(earconKind);
      const executedAtMs = clock();
      const [only] = cancelled;
      const reply =
        cancelled.length === 0
          ? NO_TIMER_RUNNING
          : cancelled.length === 1 && only
            ? `Cancelled ${timerName(only.label)}.`
            : `Cancelled ${cancelled.length} timers.`;
      dispatchShortPhrase(reply, earconKind);
      const telemetry = buildTelemetry(executedAtMs);
      await timers.flush();
      return {
        matched: true,
        ok: cancelled.length > 0,
        commandKind: "timer",
        reply,
        earcon: earconKind,
        audioFrame,
        telemetry,
        cancelledTimers: cancelled,
        timerPlan: plan,
      };
    }

    // status
    const activeTimers = timers.listActive();
    const reply = timers.remainingSummary(plan.labelQuery);
    const audioFrame = emitCue("status");
    const executedAtMs = clock();
    dispatchShortPhrase(reply, "status");
    return {
      matched: true,
      ok: true,
      commandKind: "timer",
      reply,
      earcon: "status",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      activeTimers,
      timerPlan: plan,
    };
  }

  // --- 2. MUTE / UNMUTE ---
  if (parsed.kind === "mute") {
    const label =
      parsed.target === "mic" ? "Microphone" : parsed.target === "voice" ? "Astra voice" : "Audio";
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = `[Dry-run preview] Would ${parsed.muted ? "mute" : "unmute"} ${label.toLowerCase()}.`;
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "mute",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
        muted: { muted: parsed.muted, target: parsed.target },
      };
    }
    const earconKind: EarconKind = parsed.muted ? "muted" : "confirm";
    const audioFrame = emitCue(earconKind);
    await ctx.setMuted?.(parsed.muted, parsed.target);
    const executedAtMs = clock();
    const reply = `${label} ${parsed.muted ? "muted" : "unmuted"}.`;
    if (!parsed.muted || parsed.target === "mic") {
      dispatchShortPhrase(reply, earconKind);
    }
    return {
      matched: true,
      ok: true,
      commandKind: "mute",
      reply,
      earcon: earconKind,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      muted: { muted: parsed.muted, target: parsed.target },
    };
  }

  // --- 3. STOP / CANCEL ---
  if (parsed.kind === "stop") {
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = "[Dry-run preview] Would stop speaking and halt the active task.";
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "stop",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
      };
    }
    // Interrupt active TTS playback, SHM epoch fence, and brain turn FIRST, then emit crisp stopped cue!
    // None of this waits on, or depends on, how the task's cancel turns out.
    if (ctx.shmemControlPlane) {
      ctx.shmemControlPlane.triggerVoiceBargeIn(
        ctx.actingMode === "acting_game_reflex" ? "game_reflex" : "desktop",
        true,
      );
      ctx.releaseLease?.("voice_stop");
    }
    ctx.stopSpeaking?.();
    ctx.interruptTurn?.();
    const audioFrame = emitCue("stopped");
    const inbox = ctx.missionInbox;
    const stopTask = inbox
      ? (actionCtx: MissionInboxActionContext) => inbox.stopActiveTask(actionCtx)
      : ctx.stopTaskElsewhere;
    let inboxResult: MissionInboxActResult | undefined;
    // Where the task is kept gave no answer (an attached daemon that went away): whether it
    // stopped is not known, so it is not said to have.
    let unanswered = false;
    if (stopTask) {
      try {
        inboxResult = await stopTask({
          source: ctx.source ?? "voice",
          ...(ctx.deviceName ? { deviceName: ctx.deviceName } : {}),
        });
      } catch {
        unanswered = true;
      }
    }
    const executedAtMs = clock();
    const stopOutcome = inboxResult?.stopOutcome;
    const unconfirmed = unanswered || stopOutcome === "unconfirmed";
    // A task's message says what its stop came to; with no task, speech is all that stopped.
    // "Stopped talking" is said only where this path really cut speech.
    const reply = unanswered
      ? ctx.stopSpeaking
        ? "I've stopped talking, but I couldn't confirm the task stopped."
        : "I couldn't confirm the task stopped."
      : inboxResult && stopOutcome
        ? unconfirmed && ctx.stopSpeaking
          ? `I've stopped talking. ${inboxResult.message}`
          : inboxResult.message
        : "Stopped.";
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: !unconfirmed,
      commandKind: "stop",
      reply,
      earcon: "stopped",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(inboxResult ? { inboxResult } : {}),
    };
  }

  // --- 4. UNDO ---
  if (parsed.kind === "undo") {
    if (dryRun) {
      const audioFrame = emitCue("status");
      const executedAtMs = clock();
      const reply = "[Dry-run preview] Would undo the last active Mission Inbox action.";
      dispatchShortPhrase(reply, "status");
      return {
        matched: true,
        ok: true,
        commandKind: "undo",
        reply,
        earcon: "status",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
        dryRun: true,
      };
    }
    if (!ctx.missionInbox) {
      const audioFrame = emitCue("stopped");
      const executedAtMs = clock();
      const reply = "Mission Inbox undo is not available right now.";
      dispatchShortPhrase(reply, "stopped");
      return {
        matched: true,
        ok: false,
        commandKind: "undo",
        reply,
        earcon: "stopped",
        audioFrame,
        telemetry: buildTelemetry(executedAtMs),
      };
    }
    // Emit immediate acknowledgement audio cue before disk rollback finishes, then execute real undo.
    const audioFrame = emitCue("confirm");
    const inboxResult = await ctx.missionInbox.undoActiveTask({
      source: ctx.source ?? "voice",
      ...(ctx.deviceName ? { deviceName: ctx.deviceName } : {}),
    });
    const executedAtMs = clock();
    const reply = inboxResult.message;
    dispatchShortPhrase(reply, inboxResult.ok ? "confirm" : "stopped");
    return {
      matched: true,
      ok: inboxResult.ok,
      commandKind: "undo",
      reply,
      earcon: "confirm",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      inboxResult,
    };
  }

  // --- 5. TASK / MISSION STATUS & "WHERE WERE WE?" ---
  if (parsed.kind === "task_status") {
    const report: WhereWereWeReport = ctx.missionInbox
      ? ctx.missionInbox.whereWereWe()
      : {
          taskId: null,
          objective: null,
          verified: [],
          nextDecision: null,
          spokenSummary: "Nothing is currently active in the Mission Inbox.",
        };
    const audioFrame = emitCue("status");
    const executedAtMs = clock();
    const reply = dryRun
      ? `[Dry-run preview] Would report task status (${report.spokenSummary})`
      : report.spokenSummary;
    dispatchShortPhrase(reply, "status");
    return {
      matched: true,
      ok: true,
      commandKind: "task_status",
      reply,
      earcon: "status",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
      whereWereWe: report,
    };
  }

  // --- 5b. WHAT SHE IS WATCHING / STOP WATCHING ---
  if (parsed.kind === "watch") {
    // An answer to her "Which one: …?" comes with the watch it means, by id.
    const outcome = await runWatchCommand(parsed, ctx, dryRun, reading?.watchTarget);
    if (!outcome) return { matched: false };
    const earcon: EarconKind = outcome.ok ? "status" : "stopped";
    const audioFrame = emitCue(earcon);
    const executedAtMs = clock();
    dispatchShortPhrase(outcome.reply, earcon);
    return {
      matched: true,
      ok: outcome.ok,
      commandKind: "watch",
      reply: outcome.reply,
      earcon,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
      ...(outcome.candidates ? { watchCandidates: outcome.candidates } : {}),
    };
  }

  // --- 5c. HIS MARKS ("these two") --- The cue first: a capture may take a moment.
  if (
    parsed.kind === "mark_selection" ||
    parsed.kind === "forget_marks" ||
    parsed.kind === "reanchor_marks"
  ) {
    const marks = dryRun ? null : (ctx.marks ?? null);
    const earcon: EarconKind = dryRun ? "status" : marks === null ? "stopped" : "confirm";
    const audioFrame = emitCue(earcon);
    const outcome = dryRun
      ? { ok: true, reply: `[Dry-run preview] Would ${marksPreview(parsed)}.` }
      : marks === null
        ? { ok: false, reply: MARKS_ONLY_AT_PC }
        : await runMarksCommand(parsed, marks);
    const executedAtMs = clock();
    dispatchShortPhrase(outcome.reply, earcon);
    return {
      matched: true,
      ok: outcome.ok,
      commandKind: parsed.kind,
      reply: outcome.reply,
      earcon,
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      ...(dryRun ? { dryRun: true } : {}),
    };
  }

  // --- 6. APP LAUNCH (strictly via apps.ts + permission verdict, zero shell injection) ---
  const installed = await getInstalledApps(ctx.listApps);
  const app = resolveBestDesktopApp(installed, parsed.query);
  if (!app) {
    // Unknown app name: do not hijack general conversation or invent commands.
    return { matched: false };
  }

  if (dryRun) {
    const audioFrame = emitCue("status");
    const executedAtMs = clock();
    const reply = `[Dry-run preview] Would open ${app.name}.`;
    dispatchShortPhrase(reply, "status");
    return {
      matched: true,
      ok: true,
      commandKind: "app_launch",
      reply,
      earcon: "status",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      dryRun: true,
    };
  }

  const policy =
    typeof ctx.policyContext === "function"
      ? ctx.policyContext()
      : (ctx.policyContext ?? { workspace: process.cwd() });
  const verdict = ctx.checkAppPermission
    ? await ctx.checkAppPermission(app)
    : await toolVerdict(TOOLS.openApp, { id: app.id }, policy);
  if (verdict.decision !== "allow") {
    const audioFrame = emitCue("stopped");
    const executedAtMs = clock();
    const reason =
      "reason" in verdict && typeof verdict.reason === "string" && verdict.reason
        ? verdict.reason
        : "Launching apps is currently blocked by permissions.";
    const reply = `Cannot launch ${app.name}: ${reason}`;
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: false,
      commandKind: "app_launch",
      reply,
      earcon: "stopped",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
    };
  }

  // Permission passed and exact desktop-entry id matched: emit instant earcon cue right as launch starts!
  const audioFrame = emitCue("confirm");
  const launcher = ctx.openApp ?? openApp;
  try {
    const launched = await launcher(app.id);
    const executedAtMs = clock();
    const reply = `Opening ${launched.name}.`;
    dispatchShortPhrase(reply, "confirm");
    return {
      matched: true,
      ok: true,
      commandKind: "app_launch",
      reply,
      earcon: "confirm",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
      launchedApp: launched,
    };
  } catch (error) {
    const executedAtMs = clock();
    const reply = `Could not open ${app.name}: ${error instanceof Error ? error.message : String(error)}`;
    dispatchShortPhrase(reply, "stopped");
    return {
      matched: true,
      ok: false,
      commandKind: "app_launch",
      reply,
      earcon: "confirm",
      audioFrame,
      telemetry: buildTelemetry(executedAtMs),
    };
  }
}
