import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { canonicalJson } from "./clusterFailover.ts";
import type { CommandKind } from "./commandKinds.ts";
import {
  commandSteps,
  digest,
  isAbsoluteFolder,
  PLAIN_STEP,
  type CommandStep,
} from "./commandSteps.ts";
import { isCodeRunTestsToolName } from "./ideBridge.ts";
import {
  areGone,
  fullLook,
  madeSince,
  whereabouts,
  type LookLeft,
  type TurnPlace,
} from "./madeSince.ts";
import type { RepeatedCallRules } from "./openaiBackend.ts";
import { isCalmKey } from "./operateRules.ts";
import { decodeFileUriInput } from "./pathHelpers.ts";
import { onlyReads } from "./permissions/requestsAndState.ts";
import { TOOLS_DEF } from "./permissions/toolsAndSets.ts";
import {
  formatToolError,
  isDeclinedOrRefusedToolResult,
  isFailedToolResult,
} from "./sharedToolLoop.ts";

/**
 * What has been done in one turn: a message of the user's with all that is done to answer it. The
 * turn can be cut off on the way and gone on with, and then the job may be started again from the
 * top: a Home Cluster peer drops out and the model on this computer takes over, a long job goes on
 * by itself in a next prompt, a reply is tried again, the user cuts in with a change to it. Every
 * change made is written down here, whoever asked for it and wherever it was answered, and none
 * from before the cut runs again by itself (`interrupted`).
 *
 * - What only looks always runs: its answer may have changed.
 * - A test, a check or a build runs again once anything was done after it. With nothing done
 *   since, its result is given back, once.
 * - One that first clears a folder away does not, when there is something in it that was made
 *   since: it counts as one of the next.
 * - Anything else gives back its earlier result. Asked for once more, or where that result
 *   settles nothing any more, it is put to the user, where there is a way to ask; where there
 *   is none it stays blocked.
 * - A command that only may have run, in a line that did not get to its end, is put to the user.
 * - A call that found nothing to do, or was held back, has not been made. Nor has one that only
 *   wrote files which are no longer there.
 *
 * What is done for the first time after the cut is free to be done again, as in any other reply.
 * A command line is taken apart: each command in it is a step of its own.
 */

/** Runs another tool under the name it is given (`deferredToolCatalog.ts`). */
const INVOKE_TOOL = "invoke_tool";
/** Looks up tools for it. */
const TOOL_SEARCH = "tool_search";

interface Call {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

function argumentsOf(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

/** The tool a call really runs, and what it is given. */
function realCall(toolName: string, args: Record<string, unknown>): Call {
  const inner = args["name"];
  return toolName === INVOKE_TOOL && typeof inner === "string"
    ? { toolName: inner.trim(), args: argumentsOf(args["arguments"]) }
    : { toolName, args };
}

/** True when a call only looks, so making it again after a hand-over is always safe. */
export function isReadOnlyClusterToolCall(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  return toolName === TOOL_SEARCH || onlyReads(toolName, args);
}

/** What making a call to anything but the shell a second time would do (see `CommandKind`). */
function toolCallKind({ toolName, args }: Call): CommandKind {
  if (isCodeRunTestsToolName(toolName)) return "again";
  const action = args["action"];
  switch (toolName) {
    case TOOLS_DEF.operate:
      // A text is known by what it says. What a key or a button does depends on where things
      // stand by then: the next "tab" is another field, the next "enter" another message.
      if (action === "type" || action === "fill") return "change";
      return action === "scroll" || (action === "key" && isCalmKey(String(args["keys"] ?? "")))
        ? "again"
        : "unsure";
    case TOOLS_DEF.sound:
      return action === "next" || action === "previous" || action === "play_pause"
        ? "unsure"
        : "again";
    case TOOLS_DEF.windows:
      return action === "close" ? "change" : "again";
    case TOOLS_DEF.activateSkill:
      // It reads text from outside, which the tool itself has to mark as that each time.
      return "look";
    default:
      return "change";
  }
}

/** A longer text than this is told from another by its digest. */
const MAX_KEY_CHARS = 1_000;

/** What a call does, step by step. The reason given for it is not part of that. */
function stepsOf(
  call: Call,
  onlyLooks = isReadOnlyClusterToolCall(call.toolName, call.args),
): readonly CommandStep[] {
  const { toolName, args } = call;
  const command = args["command"];
  if (toolName === TOOLS_DEF.runCommand && typeof command === "string" && command.trim() !== "") {
    const steps = commandSteps(command);
    return onlyLooks ? steps.map((step) => ({ ...step, kind: "look" })) : steps;
  }
  const told = Object.entries(args).filter(([name]) => name !== "why" && name !== "reason");
  const given = canonicalJson(Object.fromEntries(told));
  const file = {
    does: `${toolName}:${given.length > MAX_KEY_CHARS ? digest(given) : given}`,
    folder: "",
  };
  const path = args["path"];
  const onlyWrites = toolName === TOOLS_DEF.writeFile && typeof path === "string";
  return [
    {
      ...PLAIN_STEP,
      ...file,
      file,
      kind: onlyLooks ? "look" : toolCallKind(call),
      input: "",
      needs: "nothing",
      writes: onlyWrites ? [decodeFileUriInput(path)] : [],
      onlyWrites,
      shown: typeof path === "string" ? `${toolName} ${path}` : toolName,
    },
  ];
}

/** True for a step that may not simply be done twice, or of which that is not known. */
function isDeed({ kind }: CommandStep): boolean {
  return kind === "change" || kind === "unsure";
}

/** One key for everything a call changes; for one that only checks or looks, for all it does. */
function keyOf(toolName: string, steps: readonly CommandStep[]): string {
  const changes = steps.filter(isDeed);
  return (changes.length > 0 ? changes : steps)
    .map(({ does, folder, input }) => JSON.stringify([toolName, folder, input, does]))
    .join("\n");
}

export function clusterToolDedupeKey(toolName: string, args: Record<string, unknown>): string {
  const call = realCall(toolName, args);
  return keyOf(call.toolName, stepsOf(call));
}

/** How a call reads that never ran: a rule, the user, a stop or a slip in it held it back. */
const HELD_BACK =
  /^(?:Not run(?: again)?:|Not done(?::|, and not (?:asked|approved))|Not looked up:|It was not run:|Cancelled before running|Too many steps for one reply\b|Schema validation rejected\b|Loop guard halted\b|\[DRY-RUN\]|That failed: (?:blocked by CARE\b|cancelled by vHarness\b|capability grant expired\b|Direct writes to\b|Tier-3 action denied\b|tool execution blocked by vHarness\b|schema validation rejected\b|this \w+ was not made\b))/;

const OWN_TOOLS: ReadonlySet<string> = new Set(Object.values(TOOLS_DEF));
/**
 * How Astra's own tools say that there was nothing to do it to, or that the call left something
 * out: "No player is open", "Nothing was sent: ...". Not asked of anyone else's tools, whose
 * words can be about anything ("No errors, the order was placed").
 */
const NOTHING_DONE =
  /^(?:No|Nothing|There (?:is|was) nothing|Not (?:available|saved)|(?:Missions|Standing orders) are not available|That one can't be|That time could not be understood|That window is gone|Several controls match|This program does not describe|Unknown)\b/;

/** True when a call left everything as it was, so that making it now is no second time. */
function didNothing(toolName: string, resultText: string): boolean {
  return (
    isDeclinedOrRefusedToolResult(resultText) ||
    HELD_BACK.test(resultText) ||
    (OWN_TOOLS.has(toolName) && NOTHING_DONE.test(resultText))
  );
}

/** How a command line reads that did not come to an ordinary end, ended by a signal included. */
const CUT_OFF = /^(?:It was stopped\b|That failed\b|Already started\b|Exit code unknown\b)/;
const EXIT_CODE = /^Exit code (\S+)/;
/** The shell could not read the line. It may have run what stands in the lines above the slip. */
const SHELL_SLIP =
  /^(?:\S*\/)?(?:ba|da|k|z)?sh: (?:-c: )?(?:line )?\d+: (?:syntax error|unexpected EOF)\b|was unexpected at this time\./im;

/**
 * For each step of a call, whether it has certainly been run, going by how the call ended.
 * A line that failed says only that: which of its commands did, and so which came after that
 * one, is not known.
 */
function certainlyRun(steps: readonly CommandStep[], resultText: string): boolean[] {
  const code = EXIT_CODE.exec(resultText)?.[1] ?? "0";
  if (code !== "0" && SHELL_SLIP.test(resultText)) return steps.map(() => false);
  const isCutOff = CUT_OFF.test(resultText);
  const worked = !isCutOff && code === "0";
  const lastReached = steps.findLastIndex(({ needs }) => needs === "nothing");
  return steps.map(({ needs }, at) => {
    if (isCutOff) return at === 0 && needs === "nothing";
    // The shell found no such program, or was not allowed to start it: this one, or one behind it.
    if ((code === "126" || code === "127") && at >= lastReached) return false;
    return needs === "nothing" || (needs === "success" && worked);
  });
}

function asText(result: unknown): string {
  return typeof result === "string" ? result : (JSON.stringify(result ?? "") ?? "");
}

/** How a call reads that the user was asked about and answered no to. */
const SAID_NO = /^The user said no\b/;

/** How much of one argument and of one result the next model is shown again. */
const SHOWN_ARGUMENT_CHARS = 200;
const SHOWN_RESULT_CHARS = 400;
/** How many of the things done since are named beside a repeat, and how much of each. */
const SHOWN_DONE_SINCE = 3;
const SHOWN_DONE_CHARS = 60;
/** In how many folders what would be lost is told. */
const SHOWN_LOSSES = 3;

function clipped(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** What stands for the result of a call that has not come back when the turn is cut off. */
const STILL_RUNNING = "It was still running when the reply was cut off; how it ended is not known.";

const NOT_APPROVED =
  "The user was asked and it was not approved. Do not ask for it again, and go on only with what does not need it.";
/** Follows a call in the hand-over note whose later commands may not have been reached. */
const MAY_BE_PARTIAL = " [not all of it may have been run: look before doing the rest]";

interface LedgerEntry {
  readonly toolName: string;
  /** What it was given, cut to what is shown again. */
  readonly shownArgs: string;
  readonly steps: readonly CommandStep[];
  /** The part of the turn it was started in: they are counted, and each cut begins the next. */
  readonly part: number;
  /** The user allowed it as a second run: a third needs a yes of its own. */
  readonly isSecondRun: boolean;
  resultText: string;
  /** For each step, whether it was certainly run. */
  ran: readonly boolean[];
  /** What is newer on the disk was made after it. */
  endedAt: number;
  /** The model has been given the earlier result once and knows how to get a second run. */
  told: boolean;
}

/** One command of an earlier call. */
interface Run {
  readonly entry: LedgerEntry;
  readonly at: number;
}

/** How many runs under one name a step is compared with: past that it only may be one of them. */
const MOST_COMPARED = 300;

/** The call that did last what a step does, or may have. */
interface LastRun {
  readonly entry: LedgerEntry;
  readonly isCertain: boolean;
}

/** What has become of what a call did, in sentences that follow others. */
interface Aftermath {
  readonly toUser: string;
  readonly toModel: string;
}
const NOTHING_KNOWN: Aftermath = { toUser: "", toModel: "" };

/** What the calls after another one may have put somewhere. */
interface Makers {
  /** They did nothing but write files, all of them known. */
  readonly onlyWrote: boolean;
  /** One of the files known to be written is, or may be, in this folder. */
  readonly wroteIn: (folder: string) => boolean;
}

/** What keeps a call from running by itself. */
interface Repeat {
  /** The calls that did it before, or may have. */
  readonly earlier: readonly LedgerEntry[];
  /** What this call would do a second time, or may, and what of that was certainly done. */
  readonly again: readonly CommandStep[];
  readonly ran: readonly CommandStep[];
  /** It would also change something that was not, or not certainly, changed yet. */
  readonly hasMore: boolean;
  /** The model is going through the steps from before the cut once more, and this is the next. */
  readonly isReplay: boolean;
  /** It is a test or a build that would come out as it did: a second run harms nothing. */
  readonly isHarmless: boolean;
  /** The earlier result settles nothing any more. */
  readonly isUndone: boolean;
  readonly aftermath: Aftermath;
}

/**
 * False when two folders are certainly not one. "/home/me/app" is "" or "app" when the line
 * starts there or above it, and what "~" and "$APP" are is not written.
 */
function mayBeOneFolder(a: string, b: string): boolean {
  if (a === b) return true;
  if (!isAbsoluteFolder(a)) return isAbsoluteFolder(b) && mayBeOneFolder(b, a);
  if (isAbsoluteFolder(b)) return !(a.startsWith("/") && b.startsWith("/"));
  return b === "" || b.startsWith("..") || !a.startsWith("/") || a.endsWith(`/${b}`);
}

/** Whether two steps are the same thing done; "maybe" when that is not written in them. */
function sameStep(earlier: CommandStep, now: CommandStep): "yes" | "maybe" | "no" {
  const isSameInput = earlier.input === now.input;
  if (isSameInput && earlier.does === now.does && earlier.folder === now.folder) return "yes";
  // "echo y | ./deploy.sh" may be "./deploy.sh", but no other input than its own does the same.
  if (!isSameInput && earlier.input !== "" && now.input !== "") return "no";
  // Told more, or told nothing, it may still be that. Told something else, it is another one.
  const isSameTold = earlier.told === now.told || earlier.told === "" || now.told === "";
  const isSameFile =
    earlier.file.does === now.file.does && mayBeOneFolder(earlier.file.folder, now.file.folder);
  return isSameTold && isSameFile ? "maybe" : "no";
}

/** "Now it would remove ...", for a call that clears folders with something newer in them. */
function lossOf(
  { clears, surelyClears }: CommandStep,
  made: readonly string[],
  hasMore: boolean,
): Aftermath {
  const named = clears.map((folder) =>
    /(?:^|\/)\*$/.test(folder) ? "the folders builds go to" : folder,
  );
  const where = clipped([...new Set(named)].join(", "), SHOWN_ARGUMENT_CHARS);
  if (made.length === 0) {
    const may = ` Now it ${surelyClears ? "would" : "may"} clear away ${where}, and something may have been put there since.`;
    return { toUser: may, toModel: may };
  }
  const names = `${made.join(", ")}${hasMore ? " and more" : ""}`;
  const loses = ` Now it ${surelyClears ? "would also remove" : "may also replace"} what was made since`;
  // Names of files are for the user alone: the model may be on another computer.
  return { toUser: `${loses}: ${names}.`, toModel: `${loses} in ${where}.` };
}

function numberOfTimes(count: number): string {
  return ["once", "twice"][count - 1] ?? `${count} times`;
}

export class ClusterTurnLedger {
  /** The one started last at the end. */
  private readonly entries: LedgerEntry[] = [];
  /** Every step of them by its file (`CommandStep.file`), which two that may be one share. */
  private readonly runs = new Map<string, Run[]>();
  /** What the user said no to when he was asked about a second run. */
  private readonly refused: CommandStep[] = [];
  /** What he said yes to of which one yes is enough, until the turn is cut off again. */
  private readonly approved: CommandStep[] = [];
  /** The earlier call whose result was given back last, with nothing done since. */
  private givenBack: LedgerEntry | null = null;
  private answeredBy: "cluster" | "local" | null = null;
  /** How often the turn was cut off with something done in it. */
  private part = 0;
  /** The last part of the turn from before another computer took over; -1 for none. */
  private lastHandedOver = -1;
  private readonly place: TurnPlace | null;

  /** `place` tells where the commands of the turn run: without it nothing is looked up there. */
  constructor(place: TurnPlace | null = null) {
    this.place = place;
  }

  /**
   * Notes that the turn was cut off and is gone on with: from here on, what was done so far may be
   * asked for again without being meant. `byUser`: he has said something new, and may want by it
   * what he said no to before.
   */
  interrupted({ byUser = false } = {}): void {
    if (byUser) this.refused.length = 0;
    if (this.entries.length === 0) return;
    this.part += 1;
    this.approved.length = 0;
    this.givenBack = null;
    for (const entry of this.entries) entry.told = false;
  }

  /**
   * Notes which model answers from here on. The reply has changed hands when that is another
   * one than before, provided something had been done by then. A peer that is asked and gives
   * nothing takes no part: the model that goes on is the one that made the last calls itself.
   */
  answering(by: "cluster" | "local"): void {
    const isAnother = this.answeredBy !== null && this.answeredBy !== by;
    this.answeredBy = by;
    if (!isAnother || this.entries.length === 0) return;
    this.lastHandedOver = this.part;
    this.interrupted();
  }

  /** Writes down what a call did. One that only looks, or did nothing, is not a change. */
  record(toolName: string, args: Record<string, unknown>, result: unknown): void {
    const call = realCall(toolName, args);
    this.finish(this.begin(call, stepsOf(call), false), asText(result));
  }

  /** Writes a call down as it starts: the turn may be cut off before it comes back. */
  private begin(
    call: Call,
    steps: readonly CommandStep[],
    isSecondRun: boolean,
  ): LedgerEntry | null {
    if (steps.every((step) => step.kind === "look")) return null;
    const entry: LedgerEntry = {
      toolName: call.toolName,
      shownArgs: JSON.stringify(call.args, (_name, value: unknown) =>
        typeof value === "string" ? clipped(value, SHOWN_ARGUMENT_CHARS) : value,
      ),
      steps,
      part: this.part,
      isSecondRun,
      resultText: STILL_RUNNING,
      ran: [],
      endedAt: Date.now(),
      told: false,
    };
    this.entries.push(entry);
    for (const [at, step] of steps.entries()) {
      if (step.kind === "look") continue;
      const runs = this.runs.get(step.file.does);
      if (runs) runs.push({ entry, at });
      else this.runs.set(step.file.does, [{ entry, at }]);
    }
    return entry;
  }

  private finish(entry: LedgerEntry | null, resultText: string, wasStopped = false): void {
    if (entry === null) return;
    if (wasStopped || didNothing(entry.toolName, resultText)) {
      this.entries.splice(this.entries.indexOf(entry), 1);
      for (const does of new Set(entry.steps.map((step) => step.file.does))) {
        this.runs.set(
          does,
          (this.runs.get(does) ?? []).filter((run) => run.entry !== entry),
        );
      }
      return;
    }
    entry.resultText = resultText;
    entry.ran = certainlyRun(entry.steps, resultText);
    entry.endedAt = Date.now();
    this.givenBack = null;
  }

  /** Something was done after it, so the same test or build can come out differently. */
  private isDoneSince(entry: LedgerEntry): boolean {
    return entry !== this.entries.at(-1);
  }

  /** The same, by the model that answers now. */
  private isDoneSinceTheCut(entry: LedgerEntry): boolean {
    return this.isDoneSince(entry) && this.entries.at(-1)?.part === this.part;
  }

  /**
   * The last call that did the same as `step`, and whether it certainly did. One the model now
   * answering made first is no such call: making it again is not what a cut leads to.
   */
  private lastRun(toolName: string, step: CommandStep): LastRun | null {
    const runs = this.runs.get(step.file.does) ?? [];
    const [first] = runs;
    let maybe: LedgerEntry | null = null;
    for (let last = runs.length - 1; last >= 0; last -= 1) {
      const { entry, at } = runs[last] as Run;
      if (runs.length - last > MOST_COMPARED) {
        if (first && first.entry.part < this.part) maybe ??= first.entry;
        break;
      }
      const same = sameStep(entry.steps[at] as CommandStep, step);
      if (same === "no") continue;
      if (entry.part === this.part && !entry.isSecondRun) {
        // From its own last test or clean-up on, the model is in a loop of its own.
        if (step.kind === "again") return null;
        continue;
      }
      if (same === "yes" && entry.ran[at] === true) return { entry, isCertain: true };
      maybe ??= entry;
    }
    maybe ??=
      this.entries.findLast(
        (entry) =>
          entry.part < this.part && entry.toolName === toolName && entry.steps[0]?.isUnread,
      ) ?? null;
    return maybe === null ? null : { entry: maybe, isCertain: false };
  }

  /**
   * The call after the one just given back, when this is it too. The same key comes back many
   * times as a form is filled in, so that is what tells a step gone through again from a new one.
   */
  private nextInReplay(call: Call, steps: readonly CommandStep[]): Repeat | null {
    if (this.givenBack === null || call.toolName !== TOOLS_DEF.operate) return null;
    const next = this.entries[this.entries.indexOf(this.givenBack) + 1];
    // One still under way has not said yet what of it ran.
    if (!next || next.told || next.ran.length === 0 || next.ran.includes(false)) return null;
    if (keyOf(next.toolName, next.steps) !== keyOf(call.toolName, steps)) return null;
    return {
      earlier: [next],
      again: steps,
      ran: steps,
      hasMore: false,
      isReplay: true,
      isHarmless: !steps.some(isDeed),
      isUndone: false,
      aftermath: NOTHING_KNOWN,
    };
  }

  /** Tests and builds after which nothing was done, so that they would come out as they did. */
  private unchanged(toolName: string, steps: readonly CommandStep[]): Repeat | null {
    const checks = steps.filter((step) => step.kind === "again");
    const earlier = new Set<LedgerEntry>();
    for (const step of checks) {
      const last = this.lastRun(toolName, step);
      if (!last?.isCertain || last.entry.told || this.isDoneSince(last.entry)) return null;
      earlier.add(last.entry);
    }
    if (earlier.size === 0) return null;
    return {
      earlier: [...earlier],
      again: checks,
      ran: checks,
      hasMore: false,
      isReplay: false,
      isHarmless: true,
      isUndone: false,
      aftermath: NOTHING_KNOWN,
    };
  }

  /**
   * What was done after a call that may have put something where `surelyClears` or a build clears.
   * What only builds and tests have put there is made again by the build that clears it.
   */
  private makersAfter(entry: LedgerEntry, surelyClears: boolean): Makers {
    const since = this.entries.slice(this.entries.indexOf(entry) + 1).flatMap(({ steps }) => steps);
    const makers = surelyClears
      ? since.filter(({ kind }) => kind !== "look")
      : since.filter(isDeed);
    return {
      onlyWrote: makers.every(({ onlyWrites }) => onlyWrites),
      wroteIn: whereabouts(
        makers.flatMap(({ writes }) => writes),
        this.place,
      ),
    };
  }

  /** For each step, what doing it again after `lasts` would take away; null for nothing. */
  private lossesIn(
    steps: readonly CommandStep[],
    lasts: readonly (LastRun | null)[],
  ): Promise<(Aftermath | null)[]> {
    const look = fullLook();
    const makers = new Map<string, Makers>();
    return Promise.all(
      steps.map((step, at) => {
        const entry = lasts[at]?.entry;
        if (!entry || step.clears.length === 0 || !this.isDoneSince(entry)) return null;
        const key = `${this.entries.indexOf(entry)} ${step.surelyClears}`;
        const after = makers.get(key) ?? this.makersAfter(entry, step.surelyClears);
        makers.set(key, after);
        return this.lossIn(step, entry, after, look);
      }),
    );
  }

  /** What clearing its folders once more would take away; null for nothing made since. */
  private async lossIn(
    step: CommandStep,
    entry: LedgerEntry,
    { onlyWrote, wroteIn }: Makers,
    look: LookLeft,
  ): Promise<Aftermath | null> {
    const { clears, surelyClears } = step;
    const isElsewhere = onlyWrote && !clears.some(wroteIn);
    if (isElsewhere && !surelyClears) return null;
    const made = await madeSince(clears, entry.endedAt, this.place, look);
    if (made !== null) {
      const isSome = made.names.length > 0 || (made.hasMore && !isElsewhere);
      return isSome ? lossOf(step, made.names, made.hasMore) : null;
    }
    // Too much to look through, or not known where.
    return isElsewhere || !surelyClears ? null : lossOf(step, [], true);
  }

  /** What was done before of what this call would do, or null when it may run. */
  private async repeatIn(call: Call, all: readonly CommandStep[]): Promise<Repeat | null> {
    if (this.part === 0) return null;
    const steps = all.filter((step) => !this.approved.some((yes) => sameStep(yes, step) === "yes"));
    const replay = this.nextInReplay(call, steps);
    if (replay) return replay;

    const earlier = new Set<LedgerEntry>();
    const again: CommandStep[] = [];
    const ran: CommandStep[] = [];
    const losses: Aftermath[] = [];
    const gone: string[] = [];
    const lasts = steps.map((step) =>
      isDeed(step) || step.clears.length > 0 ? this.lastRun(call.toolName, step) : null,
    );
    const lookForGone = fullLook();
    const areAllGone = await Promise.all(
      steps.map(({ writes }, at) => lasts[at] !== null && areGone(writes, this.place, lookForGone)),
    );
    const allLosses = await this.lossesIn(steps, lasts);
    let isNew = false;
    for (const [at, step] of steps.entries()) {
      const last = lasts[at] ?? null;
      const isGone = areAllGone[at] === true;
      if (last === null || (isGone && step.onlyWrites)) {
        isNew ||= isDeed(step);
        continue;
      }
      const loss = allLosses[at] ?? null;
      if (loss === null && !isDeed(step)) continue;
      if (loss !== null) losses.push(loss);
      if (isGone) gone.push(...step.writes);
      earlier.add(last.entry);
      again.push(step);
      if (last.isCertain) ran.push(step);
    }
    if (again.length === 0) return isNew ? null : this.unchanged(call.toolName, steps);
    return {
      earlier: [...earlier],
      again,
      ran,
      // Beside what certainly ran, what only may have is still to be seen to on its own.
      hasMore: isNew || (ran.length > 0 && ran.length < again.length),
      isReplay: false,
      isHarmless: false,
      isUndone: gone.length > 0,
      aftermath: this.aftermathOf([...earlier], losses, gone),
    };
  }

  private aftermathOf(
    earlier: readonly LedgerEntry[],
    losses: readonly Aftermath[],
    gone: readonly string[],
  ): Aftermath {
    const files = clipped(gone.join(", "), SHOWN_ARGUMENT_CHARS);
    const lost =
      gone.length === 0
        ? ""
        : ` ${files}, which it wrote, ${gone.length > 1 ? "are" : "is"} no longer there.`;
    const now = this.entries.filter((entry) => entry.part === this.part);
    const names = now
      .slice(-SHOWN_DONE_SINCE)
      .map(({ steps }) => clipped(steps[0]?.shown ?? "", SHOWN_DONE_CHARS));
    const since = earlier.some((entry) => this.isDoneSinceTheCut(entry))
      ? ` Since then this was done: ${names.join("; ")}.`
      : "";
    const shown = losses.slice(0, SHOWN_LOSSES);
    const more = losses.length > shown.length ? " The same goes for other folders." : "";
    return {
      toUser: `${lost}${shown.map((loss) => loss.toUser).join("")}${more}${since}`,
      toModel: `${lost}${shown.map((loss) => loss.toModel).join("")}${more}${since}`,
    };
  }

  /** True when this call has already been made in this turn and may not simply run again. */
  async isHeldRepeat(toolName: string, args: Record<string, unknown>): Promise<boolean> {
    const call = realCall(toolName, args);
    return (await this.repeatIn(call, stepsOf(call))) !== null;
  }

  /** The same tools, each call going through this ledger first. */
  guard(
    functions: ChatSessionModelFunctions,
    rules?: RepeatedCallRules,
  ): ChatSessionModelFunctions {
    const guarded: Record<string, ChatSessionModelFunctions[string]> = {};
    for (const [toolName, fn] of Object.entries(functions)) {
      if (!fn) continue;
      guarded[toolName] = {
        ...fn,
        handler: (params: unknown) =>
          this.call(toolName, params, async () => fn.handler(params as never), rules),
      } as ChatSessionModelFunctions[string];
    }
    return guarded as ChatSessionModelFunctions;
  }

  private async call(
    toolName: string,
    params: unknown,
    run: () => Promise<unknown>,
    rules: RepeatedCallRules | undefined,
  ): Promise<unknown> {
    const call = realCall(toolName, argumentsOf(params));
    if (isReadOnlyClusterToolCall(call.toolName, call.args)) return run();
    if (rules?.onlyLooks(call.toolName) === true) return run();
    const steps = stepsOf(call, false);
    const repeat = await this.repeatIn(call, steps);
    if (repeat) {
      const held = this.heldBack(repeat, rules !== undefined && rules.canAsk?.() !== false);
      if (held !== null) {
        const [first, ...others] = repeat.earlier;
        const isWhole = repeat.ran.length > 0 && !repeat.hasMore && others.length === 0;
        const made = first && isWhole ? { result: first.resultText, endedAt: first.endedAt } : null;
        rules?.onHeld?.({ ...call, made });
        return held;
      }
    }
    const wasStopped = rules?.watchCall() ?? (() => false);
    const entry = this.begin(call, steps, repeat !== null);
    let result: unknown;
    try {
      result = await (repeat && rules ? rules.askFirst(this.reasonFor(repeat), run) : run());
    } catch (error) {
      // It may have done part of its work before it failed.
      this.finish(entry, formatToolError(error), wasStopped());
      throw error;
    }
    const resultText = asText(result);
    this.finish(entry, resultText, wasStopped());
    if (!repeat) return result;
    if (SAID_NO.test(resultText)) {
      // However it is written the next time: he is not asked about it again in this reply.
      this.refused.push(...repeat.again);
      return this.notRun(repeat, NOT_APPROVED);
    }
    if (!wasStopped() && !didNothing(call.toolName, resultText)) {
      // With his yes this is known to be one of the things that may be done again as needed.
      this.approved.push(...repeat.again.filter((step) => step.kind !== "change"));
    }
    return result;
  }

  /** What the model is told in place of running a repeat; null when the user is to be asked. */
  private heldBack(repeat: Repeat, canAsk: boolean): string | null {
    const { earlier, again, ran, hasMore, isReplay, isHarmless, isUndone } = repeat;
    const isCertain = ran.length > 0;
    if (!canAsk && !isHarmless) {
      const rest = hasMore
        ? "Run what is still missing in a call of its own"
        : "Go on with what is still missing";
      const tell = isCertain ? "it was done once" : "it may not have been done";
      return this.notRun(
        repeat,
        `There is no way to ask the user about a second run here. ${rest}, and tell them ${tell}.`,
      );
    }
    if (again.some((step) => this.refused.some((no) => sameStep(no, step) !== "no"))) {
      return this.notRun(repeat, NOT_APPROVED);
    }
    // Something done since makes the earlier result an old one. It still settles a change that
    // worked, until the model now answering has done something; it settles nothing about one that
    // failed, that may only be a check, or of which nothing is left.
    const isUnsure = again.some((step) => step.kind === "unsure");
    const isOpen = (entry: LedgerEntry): boolean =>
      entry.told ||
      isUndone ||
      (!hasMore &&
        !isReplay &&
        (this.isDoneSinceTheCut(entry) ||
          (this.isDoneSince(entry) && (isUnsure || isFailedToolResult(entry.resultText)))));
    if (!isCertain || earlier.every(isOpen)) return null;
    for (const entry of earlier) entry.told = true;
    this.givenBack = earlier.at(-1) ?? null;
    if (isHarmless) {
      return this.notRun(
        repeat,
        "Go on with what is still missing. Make the same call again only if it should run once more.",
      );
    }
    return this.notRun(
      repeat,
      hasMore
        ? "Run what is still missing in a call of its own. Only if the user wants all of this line done, that part a second time too, make the same call again: they are asked first."
        : "Go on with what is still missing. Only if the user wants it done a second time, make the same call again: they are asked first.",
    );
  }

  /** What the user is told about a repeat that is put to them. */
  private reasonFor({ earlier, ran, hasMore, aftermath }: Repeat): string {
    const [first] = ran;
    if (first === undefined) {
      const isWaiting = earlier.some((entry) => entry.resultText === STILL_RUNNING);
      const how = isWaiting
        ? "it had not come back when the reply was cut off"
        : "it did not get to its end, or was written in another way";
      return `Something earlier in this reply may have done this already: ${how}.${aftermath.toUser} Say yes only if it may be done now.`;
    }
    const runs = this.runs.get(first.file.does) ?? [];
    const times = runs.filter(
      ({ entry, at }) =>
        entry.ran[at] === true && sameStep(entry.steps[at] as CommandStep, first) === "yes",
    ).length;
    const named = clipped(ran.map((step) => step.shown).join("; "), SHOWN_ARGUMENT_CHARS);
    const what = hasMore ? `Part of this (${named})` : "This";
    const failed = earlier.some((entry) => isFailedToolResult(entry.resultText))
      ? " and failed"
      : "";
    return `${what} already ran ${numberOfTimes(times)} in this reply${failed}.${aftermath.toUser} Say yes only if it should run once more.`;
  }

  /** Has to begin like a call that did not run, for the tool loop to count it as none. */
  private notRun({ earlier, ran, hasMore, aftermath }: Repeat, next: string): string {
    const when = earlier.some((entry) => entry.part <= this.lastHandedOver)
      ? ", before the hand-over to another computer"
      : "";
    const named = clipped(ran.map((step) => step.shown).join("; "), SHOWN_ARGUMENT_CHARS);
    const what =
      ran.length === 0
        ? `this may have been done earlier in this turn${when}, by a call that did not get to its end or was written in another way.`
        : `${hasMore ? `part of this (${named}) was ` : ""}already executed earlier in this turn${when}.`;
    const isOld = earlier.some((entry) => this.isDoneSince(entry));
    const results = earlier.map((entry) => entry.resultText).join("\n");
    return `Not run again: ${what}${aftermath.toModel} ${next}\nIts earlier result${isOld ? ", from before other things were done" : ""}: ${results}`;
  }

  /** What the model taking over is told has been done, or null while the turn was not cut off. */
  handOverNote(): string | null {
    if (this.part === 0) return null;
    // Of a test or a build made more than once, the last time. Anything else counts each time.
    const last = new Map(
      this.entries.map((entry, at) => {
        const isCheck = entry.toolName !== TOOLS_DEF.operate && !entry.steps.some(isDeed);
        return [isCheck ? keyOf(entry.toolName, entry.steps) : at, entry];
      }),
    );
    const done = [...last.values()].map((entry, at) => {
      const isPartial = entry.steps.some(({ kind }, step) => kind !== "look" && !entry.ran[step]);
      const result = JSON.stringify(clipped(entry.resultText, SHOWN_RESULT_CHARS));
      return `${at + 1}. ${entry.toolName}(${entry.shownArgs}) -> ${result}${isPartial ? MAY_BE_PARTIAL : ""}`;
    });
    return [
      "These calls were ALREADY executed earlier in this turn, whichever computer was answering. Do NOT call them again:",
      ...done,
      "Go on from there with what is still missing. A test, a check or a build may be run again once a file has been changed.",
    ].join("\n");
  }
}
