import {
  MAX_ACTIVE_TIMERS,
  MAX_TIMER_DURATION_MS,
  MIN_TIMER_DURATION_MS,
  formatDurationWords,
  joinSpoken,
  timersNamed,
  type FastVoiceTimerManager,
} from "./earconsAndTimers.ts";
import { TIMER_NOT_A_REQUEST_RE, parseTimerEdit, parseTimerSet } from "./timerParser.ts";
import { TIMER_UNIT_MS } from "./timerTokenizer.ts";
import type {
  ActiveVoiceTimer,
  FastVoiceTimerPlan,
  FastVoiceTimerSpec,
  MarkLabel,
  ParsedFastVoiceCommand,
  TimerCommand,
} from "./types.ts";

export const NO_TIMER_RUNNING = "No timer is running.";
export const TIMERS_UNAVAILABLE = "Timers are not active right now.";

export function timerName(label: string): string {
  return label === "timer" ? "the timer" : `the ${label} timer`;
}

/** The refusal of an extend that would leave more than 24 hours on the timer. */
export function extendTooLongReply(label: string): string {
  return `Timers can't run longer than 24 hours, so I left ${timerName(label)} as it was.`;
}

export function describeTimerSpecs(specs: readonly FastVoiceTimerSpec[]): string {
  return joinSpoken(
    specs.map(
      (spec) =>
        `${formatDurationWords(spec.durationMs)}${spec.label === "timer" ? "" : ` for ${spec.label}`}`,
    ),
  );
}

/** How many timers "which one?" names; past it she says "N more". */
export const TIMERS_NAMED_IN_QUESTION = 4;

export function whichTimerQuestion(
  candidates: readonly ActiveVoiceTimer[],
  timers: FastVoiceTimerManager,
): string {
  const labelCounts = new Map<string, number>();
  for (const t of candidates) {
    const key = t.label.toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  const shown = candidates.slice(0, TIMERS_NAMED_IN_QUESTION).map((t) => {
    const left = formatDurationWords(timers.remainingMsOf(t));
    if (t.label === "timer") return `one with ${left} left`;
    return (labelCounts.get(t.label.toLowerCase()) ?? 0) > 1
      ? `${t.label} with ${left} left`
      : t.label;
  });
  if (candidates.length > TIMERS_NAMED_IN_QUESTION) {
    shown.push(`${candidates.length - TIMERS_NAMED_IN_QUESTION} more`);
  }
  return `${candidates.length} timers are running: ${joinSpoken(shown)}. Which one do you mean?`;
}

/**
 * Finds the one timer a command means: the only one running, or the one it names (an exact name
 * first, else whole words of a longer name). None, or several, change nothing.
 */
function resolveTimerTarget(
  timers: FastVoiceTimerManager,
  labelQuery: string | null,
): { timer: ActiveVoiceTimer } | { plan: FastVoiceTimerPlan } {
  const active = timers.listActive();
  const wanted = labelQuery?.trim() ?? "";
  const needle = wanted.toLowerCase();
  const candidates = timersNamed(active, wanted);
  const [only] = candidates;
  if (candidates.length === 1 && only) return { timer: only };
  if (!only) {
    const reply =
      active.length === 0 || !needle ? NO_TIMER_RUNNING : `No ${wanted} timer is running.`;
    return { plan: { action: "decline", reply } };
  }
  return {
    plan: {
      action: "ask",
      reply: whichTimerQuestion(candidates, timers),
      candidateIds: candidates.map((t) => t.id),
    },
  };
}

/** Says plainly why no timer was set when the request would pass the running limit. */
function timerCapacityReply(running: number, asked: number): string {
  const room = Math.max(0, MAX_ACTIVE_TIMERS - running);
  const what = asked === 1 ? "another" : `these ${asked}`;
  const roomPart = room === 0 ? "" : ` There's room for ${room} more.`;
  return `Only ${MAX_ACTIVE_TIMERS} timers can run at once and ${running} ${running === 1 ? "is" : "are"} running, so I didn't set ${what}.${roomPart}`;
}

/** Resolves a timer command against the running timers, without changing anything. */
export function planTimerCommand(
  cmd: TimerCommand,
  timers: FastVoiceTimerManager | null,
): FastVoiceTimerPlan {
  if (cmd.subcommand === "clarify") {
    return cmd.reason === "out_of_range"
      ? { action: "decline", reply: cmd.reply }
      : { action: "ask", reply: cmd.reply, candidateIds: [] };
  }
  if (!timers) {
    // Nothing can be running, so "give it 5 more minutes" is not about a timer.
    return cmd.subcommand === "extend" && cmd.implicit
      ? { action: "fall_through" }
      : { action: "unavailable" };
  }
  switch (cmd.subcommand) {
    case "set":
    case "set_many": {
      const specs =
        cmd.subcommand === "set"
          ? [{ durationMs: cmd.durationMs, label: cmd.label }]
          : cmd.timers.map((spec) => ({ ...spec }));
      const running = timers.listActive().length;
      if (running + specs.length > MAX_ACTIVE_TIMERS) {
        return { action: "decline", reply: timerCapacityReply(running, specs.length) };
      }
      return { action: "set", timers: specs };
    }
    case "status":
      return { action: "status", labelQuery: cmd.labelQuery };
    case "cancel": {
      if (cmd.all) {
        const active = timers.listActive();
        if (active.length === 0) return { action: "decline", reply: NO_TIMER_RUNNING };
        return {
          action: "cancel",
          timerIds: active.map((t) => t.id),
          labels: active.map((t) => t.label),
          all: true,
        };
      }
      const target = resolveTimerTarget(timers, cmd.labelQuery);
      if ("plan" in target) return target.plan;
      return {
        action: "cancel",
        timerIds: [target.timer.id],
        labels: [target.timer.label],
        all: false,
      };
    }
    case "extend": {
      if (cmd.implicit && timers.listActive().length === 0) return { action: "fall_through" };
      const target = resolveTimerTarget(timers, cmd.labelQuery);
      if ("plan" in target) return target.plan;
      const remainingMs = timers.remainingMsOf(target.timer) + cmd.addMs;
      if (remainingMs > MAX_TIMER_DURATION_MS) {
        return { action: "decline", reply: extendTooLongReply(target.timer.label) };
      }
      return {
        action: "extend",
        timerId: target.timer.id,
        label: target.timer.label,
        addMs: cmd.addMs,
        remainingMs,
      };
    }
    case "replace": {
      const target = resolveTimerTarget(timers, cmd.labelQuery);
      if ("plan" in target) return target.plan;
      return {
        action: "replace",
        timerId: target.timer.id,
        label: target.timer.label,
        durationMs: cmd.durationMs,
      };
    }
  }
}

/** True when carrying out the plan does what was asked (a question or refusal is not success). */
export function timerPlanSucceeds(plan: FastVoiceTimerPlan): boolean {
  return (
    plan.action === "set" ||
    plan.action === "extend" ||
    plan.action === "replace" ||
    plan.action === "amend_extend" ||
    plan.action === "cancel" ||
    plan.action === "status" ||
    plan.action === "leave"
  );
}

/** The amount an amended extend replaces: "5" when both were said in minutes, else "1 minute". */
export function amendedFromWords(plan: Extract<FastVoiceTimerPlan, { action: "amend_extend" }>): string {
  const unitMs = plan.sharedUnit === null ? null : TIMER_UNIT_MS[plan.sharedUnit];
  return unitMs !== null && plan.oldAddMs % unitMs === 0
    ? String(plan.oldAddMs / unitMs)
    : formatDurationWords(plan.oldAddMs);
}

/**
 * Leaves `plan.remainingMs` on a just-extended timer: by extending it by the difference when that
 * adds time, else by restarting it with that time left (no manager method shortens a timer in
 * place). Null, changing nothing, when the timer is gone or the time is out of range.
 */
export function amendExtend(
  timers: FastVoiceTimerManager,
  plan: Extract<FastVoiceTimerPlan, { action: "amend_extend" }>,
): ActiveVoiceTimer | null {
  const current = timers.listActive().find((t) => t.id === plan.timerId);
  if (!current) return null;
  const moreMs = plan.remainingMs - timers.remainingMsOf(current);
  return moreMs >= MIN_TIMER_DURATION_MS
    ? timers.extendTimer(plan.timerId, moreMs)
    : timers.replaceTimer(plan.timerId, plan.remainingMs);
}

/** The dry-run wording of a plan, completing "[Dry-run preview] Would ...". */
export function previewTimerPlan(plan: FastVoiceTimerPlan, timers: FastVoiceTimerManager | null): string {
  switch (plan.action) {
    case "set": {
      const [only] = plan.timers;
      if (plan.timers.length === 1 && only) {
        const namePart = only.label === "timer" ? "" : ` for ${only.label}`;
        return `set a timer for ${formatDurationWords(only.durationMs)}${namePart}.`;
      }
      return `set ${plan.timers.length} timers: ${describeTimerSpecs(plan.timers)}.`;
    }
    case "extend":
      return `add ${formatDurationWords(plan.addMs)} to ${timerName(plan.label)} (${formatDurationWords(plan.remainingMs)} left).`;
    case "replace":
      return `change ${timerName(plan.label)} to ${formatDurationWords(plan.durationMs)}.`;
    case "amend_extend":
      return `add ${formatDurationWords(plan.addMs)} to ${timerName(plan.label)}, not ${amendedFromWords(plan)} (${formatDurationWords(plan.remainingMs)} left).`;
    case "cancel": {
      const [only] = plan.labels;
      if (plan.all) return "cancel all active timers.";
      return plan.labels.length === 1 && only !== undefined
        ? `cancel ${timerName(only)}.`
        : `cancel ${plan.labels.length} timers.`;
    }
    case "status":
      return `check timer status (${timers ? timers.remainingSummary(plan.labelQuery) : "No timers are running."})`;
    case "ask":
      return `ask: ${plan.reply}`;
    case "decline":
    case "leave":
      return `reply: ${plan.reply}`;
    case "unavailable":
      return `reply: ${TIMERS_UNAVAILABLE}`;
    case "fall_through":
      return "leave this to the conversation.";
  }
}

// ---------- Deterministic local utterance parser ----------

const WAKE_PREFIX_RE = /^(?:hey\s+|ok(?:ay)?\s+)?(?:astra(?:\s+navi)?)[,:\s]+/i;
const SHELL_META_RE = /[;&|`$><\r\n\0]/;
const FILE_EXT_RE =
  /\.(?:md|ts|tsx|js|jsx|mjs|cjs|json|txt|py|rs|cpp|cc|c|h|hpp|html|css|yml|yaml|toml|pdf|png|jpg|jpeg|gif|csv|log|sh|bat|ps1)$/i;
const NON_APP_QUERY_RE =
  /^(?:a|an|the|this|that|my|our)\s+(?:file|folder|directory|link|url|page|tab|discussion|conversation|door|window|pod\s+bay|document|note|report|chat|email|message|ticket|issue|pull\s+request|pr|mission|task)\b/i;

export const APP_ALIAS_QUERIES: Readonly<Record<string, readonly string[]>> = {
  "vs code": ["visual studio code", "code", "vs code"],
  vscode: ["visual studio code", "code"],
  "visual studio code": ["visual studio code", "code"],
  unreal: ["unreal editor", "unreal engine", "unreal"],
  "unreal engine": ["unreal editor", "unreal engine", "unreal"],
  "unreal editor": ["unreal editor", "unreal engine"],
  chrome: ["google chrome", "chromium", "chrome"],
  firefox: ["firefox", "mozilla firefox"],
  terminal: ["konsole", "gnome terminal", "alacritty", "kitty", "terminal"],
};

function stripTrailingPunctuation(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch === "." || ch === "!" || ch === "?") {
      end -= 1;
    } else {
      break;
    }
  }
  return end === text.length ? text : text.slice(0, end);
}

const WATCH_LIST_RE =
  /^(?:what\s+are\s+you\s+(?:watching|keeping\s+an\s+eye\s+on)|are\s+you\s+watching\s+anything)$/i;
const WATCH_CANCEL_RE = /^(?:please\s+)?(?:you\s+can\s+)?stop\s+watching(?:\s+(.+))?$/i;

/** "stop watching the Orbit build" names Orbit; "stop watching" and "...the build" name nothing. */
function parseWatchCommand(text: string): ParsedFastVoiceCommand | null {
  if (WATCH_LIST_RE.test(text)) return { kind: "watch", subcommand: "list" };
  const cancel = WATCH_CANCEL_RE.exec(text);
  if (!cancel) return null;
  const target = (cancel[1] ?? "")
    .replace(/^the\s+/i, "")
    .replace(/(?:^|\s+)(?:build|project)$/i, "")
    .trim();
  if (target === "") return { kind: "watch", subcommand: "cancel", target: null };
  // A long or odd tail is conversation ("stop watching me type, it's creepy"), not a name.
  if (target.length > 60 || target.split(/\s+/).length > 4 || !/^[\w][\w .-]*$/.test(target)) {
    return null;
  }
  return { kind: "watch", subcommand: "cancel", target };
}

export function cleanUtterance(raw: string): string {
  const withoutWake = raw.replace(/\s+/g, " ").trim().replace(WAKE_PREFIX_RE, "");
  return stripTrailingPunctuation(withoutWake).trim();
}

/**
 * Deterministic zero-LLM parser for everyday voice commands.
 * Returns `null` when an utterance should go to the normal LLM conversation path.
 */
export function parseFastVoiceCommand(utterance: string): ParsedFastVoiceCommand | null {
  const text = cleanUtterance(utterance);
  if (!text || text.length > 180) return null;

  // 1. Timer cancel / query / set (checked BEFORE generic stop/cancel so "cancel timer" stays timer)
  const cancelAllMatch =
    /^(?:please\s+)?(?:cancel|stop|clear|delete|remove)\s+(?:all\s+(?:of\s+)?(?:the\s+|my\s+)?timers?)$/i.exec(
      text,
    );
  if (cancelAllMatch) {
    return { kind: "timer", subcommand: "cancel", labelQuery: null, all: true };
  }
  const cancelNamedBefore =
    /^(?:please\s+)?(?:cancel|stop|clear|delete|remove)\s+(?:the\s+|my\s+)?([a-z0-9][a-z0-9 _-]{0,40})\s+timer$/i.exec(
      text,
    );
  if (cancelNamedBefore) {
    const rawLabel = (cancelNamedBefore[1] ?? "").trim();
    const isGeneric = /^(?:active|current|running|next|last|my|the)$/i.test(rawLabel);
    return {
      kind: "timer",
      subcommand: "cancel",
      labelQuery: isGeneric ? null : rawLabel,
      all: false,
    };
  }
  const cancelTimerMatch =
    /^(?:please\s+)?(?:cancel|stop|clear|delete|remove)\s+(?:the\s+|my\s+)?timer(?:\s+(?:for|named|called)\s+([a-z0-9][a-z0-9 _-]{0,40}))?$/i.exec(
      text,
    );
  if (cancelTimerMatch) {
    return {
      kind: "timer",
      subcommand: "cancel",
      labelQuery: cancelTimerMatch[1]?.trim() || null,
      all: false,
    };
  }

  const queryTimeMatch =
    /^(?:how\s+(?:much\s+time|long)(?:\s+is)?\s+left(?:\s+on\s+(?:the\s+|my\s+)?(?:([a-z0-9][a-z0-9 _-]{0,40})\s+)?timer)?|(?:check|status\s+of)\s+(?:the\s+|my\s+)?(?:([a-z0-9][a-z0-9 _-]{0,40})\s+)?timers?|timer\s+status|what\s+timers?\s+are\s+(?:running|set|active))$/i.exec(
      text,
    );
  if (queryTimeMatch) {
    const labelQuery = (queryTimeMatch[1] ?? queryTimeMatch[2] ?? "").trim() || null;
    return { kind: "timer", subcommand: "status", labelQuery };
  }

  // Edits of a running timer ("add 5 minutes to my timer", "change my timer to 15 minutes").
  const timerEdit = parseTimerEdit(text);
  if (timerEdit) return timerEdit;

  // New timers, with corrections, fractions and several requests in one utterance.
  if (/\btimers?\b/i.test(text) && !TIMER_NOT_A_REQUEST_RE.test(text)) {
    const timerSet = parseTimerSet(text);
    if (timerSet) return timerSet;
  }

  // 2. Hands-Off kill-switch (unified across standalone desktop, attached daemon, and phone)
  if (/^(?:please\s+)?(?:hands\s+off|enable\s+hands\s+off)$/i.test(text)) {
    return { kind: "hands_off", enabled: true };
  }
  if (/^(?:please\s+)?(?:resume\s+hands|hands\s+on|disable\s+hands\s+off)$/i.test(text)) {
    return { kind: "hands_off", enabled: false };
  }

  // 3. Mute / Unmute
  const unmuteMatch =
    /^(?:please\s+)?unmute(?:\s+(?:the\s+|my\s+)?(mic|microphone|astra|voice|audio|sound|all))?$/i.exec(
      text,
    );
  if (unmuteMatch) {
    const rawTarget = (unmuteMatch[1] ?? "").toLowerCase();
    const target =
      rawTarget === "mic" || rawTarget === "microphone"
        ? "mic"
        : rawTarget === "astra" ||
            rawTarget === "voice" ||
            rawTarget === "audio" ||
            rawTarget === "sound"
          ? "voice"
          : "all";
    return { kind: "mute", muted: false, target };
  }

  const muteMatch =
    /^(?:please\s+)?(?:mute(?:\s+(?:the\s+|my\s+)?(mic|microphone|astra|voice|audio|sound|all))?|quiet\s+please|be\s+quiet|shush)$/i.exec(
      text,
    );
  if (muteMatch) {
    const rawTarget = (muteMatch[1] ?? "").toLowerCase();
    const target =
      rawTarget === "mic" || rawTarget === "microphone"
        ? "mic"
        : rawTarget === "astra" ||
            rawTarget === "voice" ||
            rawTarget === "audio" ||
            rawTarget === "sound"
          ? "voice"
          : "all";
    return { kind: "mute", muted: true, target };
  }

  // 3. Stop / Cancel
  if (
    /^(?:please\s+)?(?:stop|stop\s+that|stop\s+it|cancel|cancel\s+that|belay\s+that|abort|abort\s+that|halt|never\s*mind)$/i.test(
      text,
    )
  ) {
    return { kind: "stop" };
  }

  // 4. Undo
  if (
    /^(?:please\s+)?(?:undo|undo\s+that|undo\s+(?:the\s+)?last\s+(?:action|change|edit|task)|revert\s+that|roll\s*(?:that\s+)?back|rollback\s+that)$/i.test(
      text,
    )
  ) {
    return { kind: "undo" };
  }

  // 5. Task / Mission Status & "Where were we?"
  const whereMatch = /^(?:where\s+were\s+we|catch\s+me\s+up|recap)$/i.exec(text);
  if (whereMatch) {
    return { kind: "task_status", variant: "where_were_we" };
  }
  if (
    /^(?:task\s+status|mission\s+status|inbox\s+status|status\s+update|what(?:'s|\s+is|\s+are)\s+(?:you\s+doing|you\s+working\s+on|running|active|in\s+the\s+inbox|the\s+task\s+status|the\s+mission\s+status))$/i.test(
      text,
    )
  ) {
    return { kind: "task_status", variant: "status" };
  }

  // 5b. What she is watching, and stopping a watch.
  const watchCommand = parseWatchCommand(text);
  if (watchCommand) return watchCommand;

  // 5c. His marks ("these two"). "yes" alone is never a re-anchor: it may be her read-out (G26).
  const marksCommand = parseMarksCommand(text);
  if (marksCommand) return marksCommand;

  // 6. Safe App Launch ("open VS Code", "launch Unreal", "open Firefox")
  const appMatch = /^(?:please\s+)?(?:open|launch|start)\s+(.+)$/i.exec(text);
  if (appMatch) {
    const query = (appMatch[1] ?? "").trim();
    const words = query.split(/\s+/).filter(Boolean);
    if (
      query.length >= 2 &&
      query.length <= 64 &&
      words.length <= 5 &&
      !query.startsWith("-") &&
      !SHELL_META_RE.test(query) &&
      !/^(?:https?:\/\/|www\.)/i.test(query) &&
      !/[/\\~]/.test(query) &&
      !query.includes("..") &&
      !FILE_EXT_RE.test(query) &&
      !NON_APP_QUERY_RE.test(query)
    ) {
      return { kind: "app_launch", query };
    }
  }

  return null;
}

/** "mark this", "mark this as A", "forget A", "clear both", "clear these two", "re-anchor A". */
function parseMarksCommand(text: string): ParsedFastVoiceCommand | null {
  const label = (raw: string): MarkLabel => (raw.toUpperCase() === "A" ? "A" : "B");
  const mark = /^(?:please\s+)?mark\s+(?:this|that)(?:\s+as\s+([ab]))?$/i.exec(text);
  if (mark) return { kind: "mark_selection", label: mark[1] ? label(mark[1]) : null };
  const forget = /^(?:please\s+)?forget\s+([ab])$/i.exec(text);
  if (forget?.[1]) return { kind: "forget_marks", which: label(forget[1]) };
  if (/^(?:please\s+)?clear\s+(?:both|these\s+two)$/i.test(text)) {
    return { kind: "forget_marks", which: "both" };
  }
  const reanchor = /^(?:please\s+)?re[-\s]?anchor\s+([ab]|both)$/i.exec(text);
  if (reanchor?.[1]) {
    const which = reanchor[1].toLowerCase() === "both" ? "both" : label(reanchor[1]);
    return { kind: "reanchor_marks", which };
  }
  return null;
}
