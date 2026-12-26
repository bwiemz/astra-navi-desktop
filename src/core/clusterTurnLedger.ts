import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { canonicalJson } from "./clusterFailover.ts";
import { wordsIn } from "./commandWords.ts";
import {
  commandSteps,
  digest,
  isAbsoluteFolder,
  PLAIN_STEP,
  type CommandStep,
} from "./commandSteps.ts";
import { deedOfTool, isSameDeed } from "./deeds.ts";
import { isCodeRunTestsToolName } from "./ideBridge.ts";
import {
  LookLeft,
  madeSince,
  MOST_NAMED,
  namedIn,
  Picture,
  seeMade,
  Written,
  type Since,
  type Span,
  type Turn,
  type TurnPlace,
} from "./madeSince.ts";
import type { RepeatedCallRules } from "./openaiBackend.ts";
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
 * turn can be cut off on the way, and what goes on with it no longer sees what was done before: a
 * Home Cluster peer drops out, a long job goes on by itself in a next prompt, a reply is tried
 * again, the user cuts in with a change to it. Then the job may be started again from the top.
 *
 * Every call is written down here, and as long as nothing cuts the turn off that is all. From a cut
 * on (`interrupted`), and only about calls from before it:
 *
 * - The same deed (`deeds.ts`) is not done a second time by itself, however it is put. The user is
 *   asked, or the call is held where nobody can be asked. It is another deed when something that it
 *   goes by has changed since, by a call that is itself new, or when his own words ask for several.
 * - A step that would take away or replace what was made at its place since then is held back, with
 *   the names of it, and is put to him when it is asked for once more.
 * - Everything else runs.
 *
 * Where the earlier result still settles it, the model is given that before he is asked. A yes is
 * for one run, and a no holds until he says something new. A command that only may have run, in a
 * line that did not get to its end, is put to him too. A call that found nothing to do, or was held
 * back, has not been made. A command line is taken apart: each command in it is a step of its own.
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

/** A message as it is sent to a model, as far as it tells of calls. */
interface WireCalls {
  readonly tool_calls?: readonly {
    readonly function: { readonly name: string; readonly arguments: string };
  }[];
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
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

const OWN_TOOLS: ReadonlySet<string> = new Set(Object.values(TOOLS_DEF));

/** A longer text than this is told from another by its digest. */
const MAX_KEY_CHARS = 1_000;
/** Writes a file as a whole, whoever's tool it is. */
const WRITES_A_FILE = /^(?:create|save|write)$/;

/** What a call does, step by step. The reason given for it is not part of that. */
function stepsOf(call: Call, place: TurnPlace | null): readonly CommandStep[] {
  const { toolName, args } = call;
  const command = args["command"];
  if (typeof command === "string" && command.trim() !== "") {
    if (toolName === TOOLS_DEF.runCommand) return commandSteps(command);
    if (toolName === TOOLS_DEF.remote) {
      const there = `//${String(args["machine"] ?? "")}/`;
      return commandSteps(command, false).map((step) => ({
        ...step,
        folder: there + step.folder,
        writes: [],
        goesBy: [],
        clears: PLAIN_STEP.clears,
      }));
    }
  }
  const told = Object.entries(args).filter(([name]) => name !== "why" && name !== "reason");
  const given = canonicalJson(Object.fromEntries(told));
  const path = args["path"] ?? args["file_path"];
  const file = typeof path === "string" ? decodeFileUriInput(path) : null;
  const inWorkspace =
    place && file?.startsWith(`${place.workspace}/`)
      ? file.slice(place.workspace.length + 1)
      : file;
  const deed = deedOfTool(toolName, args, OWN_TOOLS.has(toolName));
  const isWhole = wordsIn(toolName).some((word) => WRITES_A_FILE.test(word));
  return [
    {
      ...PLAIN_STEP,
      // A skill's text comes from outside, which the tool itself has to mark as that each time.
      kind: deed ? "deed" : toolName === TOOLS_DEF.activateSkill ? "look" : "work",
      does: `${toolName}:${given.length > MAX_KEY_CHARS ? digest(given) : given}`,
      deed,
      writes: inWorkspace === null ? [] : [inWorkspace.replace(/^(?:\.\/)+/, "")],
      writesAnew: isWhole,
      remakes: isCodeRunTestsToolName(toolName),
      shown: file === null ? toolName : `${toolName} ${file}`,
    },
  ];
}

function exactKey({ folder, does }: CommandStep): string {
  return `${folder}\n${does}`;
}

/** One key for everything a call changes; for one that only looks, for all it does. */
export function clusterToolDedupeKey(toolName: string, args: Record<string, unknown>): string {
  const call = realCall(toolName, args);
  const steps = stepsOf(call, null);
  const changes = steps.filter(({ kind }) => kind !== "look");
  return [call.toolName, ...(changes.length > 0 ? changes : steps).map(exactKey)].join("\n");
}

/** How a call reads that never ran: a rule, the user, a stop or a slip in it held it back. */
const HELD_BACK =
  /^(?:Not run(?: again)?:|Not done(?::|, and not (?:asked|approved))|Not looked up:|It was not run:|Cancelled before running|Too many steps for one reply\b|Schema validation rejected\b|Loop guard halted\b|\[DRY-RUN\]|That failed: (?:blocked by CARE\b|cancelled by vHarness\b|capability grant expired\b|Direct writes to\b|Tier-3 action denied\b|tool execution blocked by vHarness\b|schema validation rejected\b|this \w+ was not made\b))/;

/**
 * How Astra's own tools say that there was nothing to do it to, or that the call left something
 * out: "No player is open", "Nothing was sent: ...". Not asked of anyone else's tools, whose
 * words can be about anything ("No errors, the order was placed").
 */
const NOTHING_DONE =
  /^(?:No|Nothing|There (?:is|was) nothing|Not (?:available|saved)|(?:Missions|Standing orders) are not available|That one can't be|That time could not be understood|That window is gone|Several controls match|This program does not describe|Unknown)\b/;

/** True when a call left everything as it was, so that making it now is no second time. */
function didNothing(toolName: string, steps: readonly CommandStep[], resultText: string): boolean {
  return (
    isDeclinedOrRefusedToolResult(resultText) ||
    HELD_BACK.test(resultText) ||
    (OWN_TOOLS.has(toolName) && NOTHING_DONE.test(resultText)) ||
    wasNotStarted(steps, resultText)
  );
}

/** How a command line reads that did not come to an ordinary end, ended by a signal included. */
const CUT_OFF = /^(?:It was stopped\b|That failed\b|Already started\b|Exit code unknown\b)/;
const EXIT_CODE = /^Exit code (\S+)/;
/** The shell could not read the line. It may have run what stands in the lines above the slip. */
const SHELL_SLIP =
  /^(?:\S*\/)?(?:ba|da|k|z)?sh: (?:-c: )?(?:line )?\d+: (?:syntax error|unexpected EOF)\b|was unexpected at this time\./im;

/** How a shell says that it could not start what a line names: "sh: 1: ./x.sh: not found". */
const NOT_STARTED =
  /^(?:\S*\/)?(?:ba|da|k|z)?sh: (?:(?:line )?\d+: )?(\S+): (?:.*: )?(?:command not found|not found|No such file or directory|Permission denied|Is a directory)$/gm;
const SHELL = /^(?:\S*\/)?(?:ba|da|k|z)?sh$/;
/** How much of what was printed is searched for that. */
const MAX_CHARS_SEARCHED = 2_000;

/** True when all a line does beside looking is to start one program, and that was not there. */
function wasNotStarted(steps: readonly CommandStep[], resultText: string): boolean {
  if (!/^12[67]$/.test(EXIT_CODE.exec(resultText)?.[1] ?? "")) return false;
  const [deed, ...others] = steps.filter((step) => step.kind !== "look");
  if (deed === undefined || others.length > 0) return false;
  // By its name: a script that ran, and did not find a program of its own, ends just the same.
  const words = clipped(deed.shown, MAX_CHARS_SEARCHED).split(/\s+/);
  const [first = "", second] = words.filter((word) => !/^\w+=/.test(word));
  const program = SHELL.test(first) ? second : first;
  const said = resultText.slice(0, MAX_CHARS_SEARCHED).matchAll(NOT_STARTED);
  return [...said].some(([, name]) => name === program);
}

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
const SHOWN_RESULT_CHARS = 160;
/** All of that together: his request has to stay in what the model can read beside it. */
const MOST_NOTE_CHARS = 2_000;
/** How many of the things done since are named beside a repeat, and how much of each. */
const SHOWN_DONE_SINCE = 3;
const SHOWN_DONE_CHARS = 60;

function clipped(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** What a call was given, with long texts in it cut. */
function shownArguments({ args }: Call): string {
  return JSON.stringify(args, (_name, value: unknown) =>
    typeof value === "string" ? clipped(value, SHOWN_ARGUMENT_CHARS) : value,
  );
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
  /** Which call of the turn it is, counted from 1. */
  readonly no: number;
  readonly makes: Makes;
  /** For each step, whether nothing from before the last cut was that same step. */
  readonly isNew: readonly boolean[];
  /** The part of the turn it was made in: they are counted, and each cut begins the next. */
  part: number;
  resultText: string;
  /** For each step, whether it was certainly run. */
  ran: readonly boolean[];
  readonly beganAt: number;
  endedAt: number;
  /** The model has been given this result since the last cut and knows how to get another run. */
  told: boolean;
}

/** One command of an earlier call. */
interface Run {
  readonly entry: LedgerEntry;
  readonly at: number;
}

/** How many runs under one name a step is compared with: the first and the last ones. */
const MOST_COMPARED = 100;

/** A step that would do again what was done before the cut. */
interface Again {
  readonly step: CommandStep;
  /** The calls that did it, or may have when none certainly did; the latest at the end. */
  readonly runs: readonly Run[];
  readonly isCertain: boolean;
  /** What it would take away or replace, where that is what speaks against it. */
  readonly loses: readonly string[];
  /** The earlier result still says all there is to it, so the model is given that first. */
  readonly isSettled: boolean;
}

/** What keeps a call from running by itself; `hasMore`: it would do something new as well. */
interface Repeat {
  readonly again: readonly Again[];
  readonly hasMore: boolean;
  /** It is only given back, and nobody is asked about it. */
  readonly isReplay?: boolean;
}

/** What scripts are kept in: "npm run deploy" often runs "scripts/deploy.sh". */
const SCRIPTS_FOLDER = /(?:^|\/)(?:bin|ci|ops|scripts?|tools?)$/;

function withoutScripts(folder: string): string {
  return folder.replace(SCRIPTS_FOLDER, "");
}

/**
 * False when two folders are certainly not one. "/home/me/app" is "" or "app" when the line
 * starts there or above it, and what "~" and "$APP" are is not written.
 */
function mayBeOneFolder(one: string, other: string): boolean {
  const [a, b] = [withoutScripts(one), withoutScripts(other)];
  if (a === b) return true;
  if (!isAbsoluteFolder(a)) return isAbsoluteFolder(b) && mayBeOneFolder(b, a);
  if (isAbsoluteFolder(b)) return !(a.startsWith("/") && b.startsWith("/"));
  return b === "" || b.startsWith("..") || !a.startsWith("/") || a.endsWith(`/${b}`);
}

function isSame(earlier: CommandStep, now: CommandStep): boolean {
  if (earlier.deed === null || now.deed === null) return exactKey(earlier) === exactKey(now);
  return mayBeOneFolder(earlier.folder, now.folder) && isSameDeed(earlier.deed, now.deed);
}

/** What makes something new for "git push" to push, and for "npm publish" to publish. */
const MAKES_COMMITS = /^git\b.*\b(?:am|cherry-pick|commit|merge|pull|rebase|revert|tag)\b/;
const MAKES_A_VERSION = /^(?:npm|pnpm|yarn)\b.*\bversion\b/;

/** True when `deed` goes by what `other` has changed: a file it is or sends, a text that was typed. */
function goesBy(deed: CommandStep, other: CommandStep): boolean {
  if (
    other.writes.some((path) => deed.goesBy.some((by) => path === by || path.startsWith(`${by}/`)))
  )
    return true;
  const name = deed.deed?.name ?? "";
  const makes =
    name === "git push"
      ? MAKES_COMMITS
      : /^(?:npm publish|publish)$/.test(name)
        ? MAKES_A_VERSION
        : null;
  return makes?.test(other.shown) === true && mayBeOneFolder(other.folder, deed.folder);
}

function numberOfTimes(count: number): string {
  return ["once", "twice"][count - 1] ?? `${count} times`;
}

/** True for a call that does more than look, test and build. */
function hasChanged({ steps }: Pick<LedgerEntry, "steps">): boolean {
  return steps.some(({ kind, remakes }) => kind !== "look" && !remakes);
}

/** These make no files where builds put theirs, but for the ones that the line names. */
const MAKES_NONE =
  /^(?:cat|chmod|echo|git(?: -C \S+)? (?:add|commit|push|tag)|(?:npm|pip3?|pnpm|yarn) (?:add|ci|i|install)|printf|rm|rmdir)\b/;
const NAMES_ALL = /^(?:cp|mv|sed|tee|touch)\b/;
/** The tools of Astra that may make files without naming them. */
const MAKES_ANY: ReadonlySet<string> = new Set([
  TOOLS_DEF.runCommand,
  TOOLS_DEF.operate,
  TOOLS_DEF.startMission,
]);

/** From when to when a call ran; one that has not come back runs on. */
function spanOf({ beganAt, endedAt, resultText }: LedgerEntry): Span {
  return { from: beganAt, to: resultText === STILL_RUNNING ? Infinity : endedAt };
}

/** What files a call may make that it does not name: "again" such as can be made again. */
type Makes = "any" | "again" | null;

function whatMakes(toolName: string, steps: readonly CommandStep[]): Makes {
  if (OWN_TOOLS.has(toolName) && !MAKES_ANY.has(toolName)) return null;
  const isCommand = toolName === TOOLS_DEF.runCommand;
  const makesAny = steps.some(({ kind, remakes, shown, writes }) => {
    if (remakes || !(kind === "work" || (kind === "deed" && isCommand))) return false;
    const isNamed = !isCommand || NAMES_ALL.test(shown);
    const isTold = MAKES_NONE.test(shown) || (isNamed && writes.length > 0);
    return !isTold || writes.some((path) => /[$%]/.test(path));
  });
  return makesAny ? "any" : steps.some(({ remakes }) => remakes) ? "again" : null;
}

export class ClusterTurnLedger {
  /** The one started last at the end. */
  private readonly entries: LedgerEntry[] = [];
  /** Every step of them by what it does, and by what it writes; deeds also by their name. */
  private readonly runs = new Map<string, Run[]>();
  /** What the user said no to when he was asked about a second run. */
  private readonly refused: CommandStep[] = [];
  private answeredBy: "cluster" | "local" | null = null;
  /** How often the turn was cut off with something done in it. */
  private part = 0;
  /** How many calls there were so far, up to the last cut, and up to the last look at all places. */
  private count = 0;
  private countAtCut = 0;
  private countSeen = 0;
  /** What was seen of the places that were cleared away or filled so far. */
  private readonly picture = new Picture();
  /** What came after each call that was looked at since. */
  private readonly sinceCalls = new Map<LedgerEntry, Since>();
  /** What each step was found to take away. */
  private readonly lost = new Map<string, readonly string[]>();
  /**
   * True while the model goes through what it did before the cut once more, false once it does
   * something new; null as long as nothing has told.
   */
  private isReplaying: boolean | null = null;
  /** The last part of the turn from before another computer took over; -1 for none. */
  private lastHandedOver = -1;
  /** Another computer has taken over and has changed nothing and run no command yet. */
  private isJustHandedOver = false;
  private readonly place: TurnPlace | null;
  private onCut: (() => void) | undefined;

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
    for (const entry of this.entries) entry.told = false;
    if (this.entries.length > 0) this.cut([]);
  }

  /**
   * Notes what is left of the conversation after it was shortened to fit the model's context. A
   * call of this prompt that is no longer in it is one from before a cut.
   */
  shortenedTo(messages: readonly WireCalls[]): void {
    const left = messages.flatMap(({ tool_calls = [] }) =>
      tool_calls.map(({ function: { name, arguments: args } }) =>
        shownArguments(realCall(name, argumentsOf(parsed(args)))),
      ),
    );
    const now = this.entries.filter(({ part }) => part === this.part);
    const stays = now.filter(({ shownArgs }) => left.includes(shownArgs));
    if (stays.length < now.length) this.cut(stays);
  }

  /** Begins the next part of the turn, with the calls in it that the model still sees. */
  private cut(stays: readonly LedgerEntry[]): void {
    this.part += 1;
    this.countAtCut = this.count;
    this.sinceCalls.clear();
    this.lost.clear();
    this.isReplaying = null;
    for (const entry of stays) entry.part = this.part;
    this.onCut?.();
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
    this.isJustHandedOver = true;
    this.interrupted();
  }

  /** Writes down what a call did. One that only looks, or did nothing, is not a change. */
  record(
    toolName: string,
    args: Record<string, unknown>,
    result: unknown,
    beganAt = Date.now(),
  ): void {
    if (isReadOnlyClusterToolCall(toolName, args)) return;
    const call = realCall(toolName, args);
    this.finish(this.begin(call, stepsOf(call, this.place), beganAt), asText(result));
  }

  /** Writes a call down as it starts: the turn may be cut off before it comes back. */
  private begin(
    call: Call,
    steps: readonly CommandStep[],
    beganAt = Date.now(),
  ): LedgerEntry | null {
    if (steps.every((step) => step.kind === "look")) return null;
    this.count += 1;
    const entry: LedgerEntry = {
      toolName: call.toolName,
      shownArgs: shownArguments(call),
      steps,
      no: this.count,
      makes: whatMakes(call.toolName, steps),
      isNew: steps.map((step) => !this.isRepeat(call.toolName, step)),
      part: this.part,
      resultText: STILL_RUNNING,
      ran: [],
      beganAt,
      endedAt: beganAt,
      told: false,
    };
    this.entries.push(entry);
    for (const [at, step] of steps.entries()) {
      for (const key of this.keysOf(call.toolName, step)) {
        const runs = this.runs.get(key);
        if (runs) runs.push({ entry, at });
        else this.runs.set(key, [{ entry, at }]);
      }
    }
    return entry;
  }

  private keysOf(toolName: string, step: CommandStep): string[] {
    if (step.kind === "look") return [];
    const files =
      toolName === TOOLS_DEF.runCommand ? [] : step.writes.map((path) => `${toolName}>${path}`);
    return [exactKey(step), ...(step.deed ? [`!${step.deed.name}`] : []), ...files];
  }

  private finish(entry: LedgerEntry | null, resultText: string, wasStopped = false): void {
    if (entry === null) return;
    if (wasStopped || didNothing(entry.toolName, entry.steps, resultText)) {
      this.entries.splice(this.entries.indexOf(entry), 1);
      for (const key of new Set(entry.steps.flatMap((step) => this.keysOf(entry.toolName, step)))) {
        this.runs.set(
          key,
          (this.runs.get(key) ?? []).filter((run) => run.entry !== entry),
        );
      }
      return;
    }
    entry.resultText = resultText;
    entry.ran = certainlyRun(entry.steps, resultText);
    entry.endedAt = Date.now();
    // A test, a build or a look belongs to going on as much as to starting over.
    const telling = entry.steps.flatMap(({ kind, remakes }, at) =>
      kind === "look" || remakes ? [] : (entry.isNew[at] ?? true),
    );
    if (telling.includes(true)) this.isReplaying = false;
    else if (entry.steps.some((step) => step.kind === "deed" || step.writesAnew))
      this.isReplaying ||= telling.length > 0;
  }

  /** The calls of this turn that did the same as `step`, or may have. */
  private runsOf(step: CommandStep): Run[] {
    const runs = this.runs.get(step.deed ? `!${step.deed.name}` : exactKey(step)) ?? [];
    const some =
      runs.length <= MOST_COMPARED
        ? runs
        : [...runs.slice(0, MOST_COMPARED / 2), ...runs.slice(-MOST_COMPARED / 2)];
    return some.filter(({ entry, at }) => isSame(entry.steps[at] as CommandStep, step));
  }

  private isFromBefore({ entry }: Run): boolean {
    return entry.part < this.part;
  }

  /** True when a step was done before the last cut, or the file it writes was written then. */
  private isRepeat(toolName: string, step: CommandStep): boolean {
    if (this.part === 0) return false;
    const files = this.keysOf(toolName, step).filter((key) => key.startsWith(`${toolName}>`));
    return [this.runsOf(step), ...files.map((key) => this.runs.get(key) ?? [])].some((runs) =>
      runs.some((run) => this.isFromBefore(run)),
    );
  }

  /** What was done after a call, up to now. */
  private after(entry: LedgerEntry): readonly LedgerEntry[] {
    return this.entries.slice(this.entries.indexOf(entry) + 1);
  }

  /**
   * True when something that a deed goes by has changed since it was done: before the cut, unless
   * the model is starting over, or by a call of its own that is new (`line`: in this same one).
   */
  private isAnother(step: CommandStep, last: LedgerEntry, line: readonly CommandStep[]): boolean {
    const isInLine = line.some((other) => {
      if (!goesBy(step, other)) return false;
      // "git commit && git push" gets there only with something new to push.
      if (MAKES_COMMITS.test(other.shown)) return step.needs !== "nothing" || !this.isReplaying;
      return !this.isReplaying && !this.isRepeat(TOOLS_DEF.runCommand, other);
    });
    return (
      isInLine ||
      this.after(last).some(
        (entry) =>
          !isFailedToolResult(entry.resultText) &&
          entry.steps.some((other, at) => {
            if (entry.ran[at] !== true || !goesBy(step, other)) return false;
            if (entry.part < this.part) return !this.isReplaying;
            return entry.isNew[at] === true || MAKES_COMMITS.test(other.shown);
          }),
      )
    );
  }

  /** Nothing was done since that this could be meant for, or the model is starting over. */
  private isSettled(toolName: string, step: CommandStep, last: LedgerEntry): boolean {
    // All that a tool of Astra's own does is in what it is given.
    if (toolName !== TOOLS_DEF.runCommand && toolName !== TOOLS_DEF.operate && step.kind === "deed")
      return true;
    return this.isReplaying || !this.after(last).some(hasChanged);
  }

  /** The turn so far, for a look at the disk; null where nothing is looked up there. */
  private get turn(): Turn | null {
    if (this.place === null) return null;
    const calls = this.entries
      .filter(({ makes }) => makes !== null)
      .map((entry) => ({ ...spanOf(entry), ...entry, isAgain: entry.makes === "again" }));
    return { place: this.place, picture: this.picture, count: this.count, calls };
  }

  /**
   * Looks at all places before a call that would mix with what others have made there: one that
   * makes some of it again, and the first one after a cut.
   */
  private async seeBefore(makes: Makes, look: LookLeft): Promise<void> {
    const isFirst = this.part > 0 && this.count === this.countAtCut;
    const isMixed =
      makes === "again" &&
      this.entries.some((entry) => entry.no > this.countSeen && entry.makes === "any");
    const turn = this.turn;
    if (turn === null || !(isFirst || isMixed)) return;
    await this.picture.look(this.picture.kept, turn, look.files);
    this.countSeen = this.count;
  }

  /** Looks at what a call has cleared away or filled, before anything else can get in there. */
  private async seeAfter(entry: LedgerEntry | null): Promise<void> {
    const turn = this.turn;
    if (turn === null || entry === null || !this.entries.includes(entry)) return;
    const { steps, makes } = entry;
    const isAgain = makes === "again";
    await seeMade(turn, {
      clears: steps.flatMap(({ clears }) => (clears.isWide ? [] : clears.paths)),
      writes: steps.flatMap(({ writes, writesAnew }) => (writesAnew ? writes : [])),
      isAgain,
    });
    if (isAgain) this.countSeen = this.count;
  }

  /** What came after a call, up to the last cut. */
  private sinceCall(last: LedgerEntry): Since {
    const known = this.sinceCalls.get(last);
    if (known) return known;
    const after = this.after(last).filter(({ part }) => part < this.part);
    const since = {
      call: spanOf(last),
      after: last.no,
      until: this.countAtCut,
      written: new Written(
        after.flatMap(({ steps }) => steps.flatMap(({ writes }) => writes)),
        this.place,
      ),
      isUnclear: after.some(({ makes }) => makes === "any"),
    };
    this.sinceCalls.set(last, since);
    return since;
  }

  /** What doing a step over again would take away or replace of what other calls made since. */
  private async losses(
    step: CommandStep,
    last: LedgerEntry,
    look: LookLeft,
  ): Promise<readonly string[]> {
    const key = exactKey(step);
    // Done again since the cut, there is nothing left from before it.
    if (this.runsOf(step).some((run) => !this.isFromBefore(run))) return [];
    // What was there once is not to go because it was made again meanwhile.
    const told = this.lost.get(key) ?? look.told.get(key);
    if (told) return told;
    const since = this.sinceCall(last);
    const turn = this.turn;
    const own = { paths: step.writesAnew ? step.writes : [], isCertain: true, isWide: false };
    const names = [
      ...(await madeSince(own, since, turn, look)),
      ...(await madeSince(step.clears, since, turn, look)),
    ];
    // What neither a build nor its own words tell may stand in the program that is run.
    if (names.length === 0 && step.kind === "work" && !step.remakes && step.goesBy.length > 0) {
      const { paths } = since.written;
      names.push(...(await namedIn(step.shown, step.goesBy[0] ?? null, paths, this.place)));
    }
    look.told.set(key, names);
    if (names.length > 0) this.lost.set(key, names);
    return names;
  }

  /** What speaks against running one step just so; null for nothing. */
  private async whyNot(
    toolName: string,
    step: CommandStep,
    line: readonly CommandStep[],
    rules: RepeatedCallRules | undefined,
    look: LookLeft,
  ): Promise<Again | null> {
    if (step.kind === "look") return null;
    const every = this.runsOf(step);
    if (!every.some((run) => this.isFromBefore(run))) return null;
    // A yes was for one run of a deed: that one counts as well then.
    const all = step.deed ? every : every.filter((run) => this.isFromBefore(run));
    const last = (all.at(-1) as Run).entry;
    // Written in another way it may be another one after all.
    const certain = all.filter(
      ({ entry, at }) =>
        entry.ran[at] === true && exactKey(entry.steps[at] as CommandStep) === exactKey(step),
    );
    const isCertain = certain.length > 0;
    const again = {
      step,
      runs: isCertain ? certain : all,
      isCertain,
      loses: [],
      isSettled: this.isSettled(toolName, step, last),
    };
    if (step.deed !== null) {
      if (this.isRefused(step)) return again;
      const wanted = rules?.timesAskedFor?.(wordsIn(step.deed.name)) ?? 1;
      return wanted > every.length || this.isAnother(step, last, line) ? null : again;
    }
    const names = await this.losses(step, last, look);
    return names.length > 0 ? { ...again, loses: names, isSettled: true } : null;
  }

  private isRefused(step: CommandStep): boolean {
    return this.refused.some((no) => isSame(no, step));
  }

  private timesDone(step: CommandStep): number {
    return this.runsOf(step).filter(({ entry, at }) => entry.ran[at] === true).length;
  }

  private async compared(
    call: Call,
    steps: readonly CommandStep[],
    rules?: RepeatedCallRules,
    look = new LookLeft(),
  ): Promise<Repeat | null> {
    if (this.part === 0) return null;
    // The same step ten times over in one line is looked at once.
    const looked = new Map<string, Again | null>();
    for (const [at, step] of steps.entries()) {
      const key = exactKey(step);
      if (looked.has(key)) continue;
      const line = steps.slice(0, at);
      looked.set(key, await this.whyNot(call.toolName, step, line, rules, look));
    }
    const all = steps.map((step) => looked.get(exactKey(step)) ?? null);
    const again = [...looked.values()].filter((one) => one !== null);
    if (again.length === 0) return this.replayed(call.toolName, steps);
    const isOpen = steps.some((step, at) => all[at] === null && step.kind !== "look");
    const isMixed = again.some((one) => one.isCertain) && !again.every((one) => one.isCertain);
    return { again, hasMore: isOpen || isMixed };
  }

  /** Whatever changed something is not made over, word for word, as the first thing after a hand-over. */
  private replayed(toolName: string, steps: readonly CommandStep[]): Repeat | null {
    if (!this.isJustHandedOver || !hasChanged({ steps })) return null;
    const isSameCall = (one: LedgerEntry): boolean =>
      one.steps.map(exactKey).join() === steps.map(exactKey).join();
    // Going on with a form takes the same keys again: only from its start is it filled in once more.
    const entry =
      toolName === TOOLS_DEF.operate
        ? this.entries.find((one) => one.toolName === toolName && !one.told)
        : this.entries.findLast(isSameCall);
    if (!entry || !isSameCall(entry)) return null;
    const again = steps.map((step, at) => ({
      step,
      runs: [{ entry, at }],
      isCertain: entry.ran[at] === true,
      loses: [],
      isSettled: true,
    }));
    return { again, hasMore: false, isReplay: true };
  }

  /** True when this call has already been made in this turn and may not simply run again. */
  async isHeldRepeat(toolName: string, args: Record<string, unknown>): Promise<boolean> {
    if (isReadOnlyClusterToolCall(toolName, args)) return false;
    const call = realCall(toolName, args);
    return (await this.compared(call, stepsOf(call, this.place))) !== null;
  }

  /** The same tools, each call going through this ledger first. */
  guard(
    functions: ChatSessionModelFunctions,
    rules?: RepeatedCallRules,
  ): ChatSessionModelFunctions {
    this.onCut = rules?.onCut?.bind(rules);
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
    if (
      isReadOnlyClusterToolCall(call.toolName, call.args) ||
      rules?.onlyLooks(call.toolName) === true
    ) {
      this.isJustHandedOver &&= call.toolName !== TOOLS_DEF.runCommand;
      return run();
    }
    const steps = stepsOf(call, this.place);
    const look = new LookLeft();
    const repeat = await this.compared(call, steps, rules, look);
    if (repeat) {
      const held = this.heldBack(repeat, rules !== undefined && rules.canAsk?.() !== false);
      if (held !== null) {
        this.isReplaying = true;
        const [first, ...others] = new Set(repeat.again.map(({ runs }) => runs.at(-1)?.entry));
        // One that may be meant once more is no receipt for a second time.
        const isReceipt =
          first &&
          others.length === 0 &&
          !repeat.hasMore &&
          repeat.again.every((one) => one.isCertain && one.isSettled);
        rules?.onHeld?.({
          ...call,
          made: isReceipt ? { result: first.resultText, endedAt: first.endedAt } : null,
        });
        return held;
      }
    }
    this.isJustHandedOver = false;
    const wasStopped = rules?.watchCall() ?? (() => false);
    // What he is asked has to be told before this call counts as one of the earlier ones.
    const reason = repeat ? this.reasonFor(repeat) : "";
    await this.seeBefore(whatMakes(call.toolName, steps), look);
    const entry = this.begin(call, steps);
    let result: unknown;
    try {
      result = await (repeat && rules ? rules.askFirst(reason, run) : run());
    } catch (error) {
      // It may have done part of its work before it failed.
      this.finish(entry, formatToolError(error), wasStopped());
      await this.seeAfter(entry);
      throw error;
    }
    const resultText = asText(result);
    this.finish(entry, resultText, wasStopped());
    await this.seeAfter(entry);
    if (!repeat || !SAID_NO.test(resultText)) return result;
    // However it is written the next time: he is not asked about it again in this reply.
    this.refused.push(...repeat.again.map(({ step }) => step));
    this.isReplaying = true;
    return this.notRun(repeat, NOT_APPROVED);
  }

  /** What the model is told in place of running a repeat; null when it may run, or he is asked. */
  private heldBack(repeat: Repeat, canAsk: boolean): string | null {
    const { again, hasMore } = repeat;
    const rest = hasMore
      ? "Run what is still missing in a call of its own"
      : "Go on with what is still missing";
    if (repeat.isReplay) {
      for (const { entry } of again.flatMap(({ runs }) => runs)) entry.told = true;
      return this.notRun(repeat, `${rest}.`);
    }
    if (!canAsk) {
      const times = Math.max(...again.map(({ step }) => this.timesDone(step)));
      const tell =
        times === 0 ? "it may not have been done" : `it was done ${numberOfTimes(times)}`;
      return this.notRun(
        repeat,
        `There is no way to ask the user about a second run here. ${rest}, and tell them ${tell}.`,
      );
    }
    if (again.some(({ step }) => this.isRefused(step))) return this.notRun(repeat, NOT_APPROVED);
    // One earlier run for each time it is asked for: a job with three of them has three to go through.
    const sure = again.filter((one) => one.isCertain);
    const untold = sure.map(
      ({ runs, loses }) =>
        runs.slice(loses.length > 0 ? -1 : 0).find(({ entry }) => !entry.told)?.entry,
    );
    if (!sure.every((one) => one.isSettled) || untold.every((entry) => entry === undefined))
      return null;
    for (const entry of untold) if (entry) entry.told = true;
    const more = hasMore ? "all of this line done, that part once more too" : "it done once more";
    return this.notRun(
      repeat,
      `${rest}. Only if the user wants ${more}, make the same call again: they are asked first.`,
    );
  }

  /** What the user is told about a repeat that is put to him. */
  private reasonFor({ again, hasMore }: Repeat): string {
    const sure = again.filter((one) => one.isCertain);
    const [first] = sure;
    const since = this.sinceThen(again, true);
    if (first === undefined) {
      const runs = again.flatMap((one) => one.runs);
      const like = runs.filter(({ entry, at }) => entry.ran[at] === true).at(-1);
      const how = runs.some(({ entry }) => entry.resultText === STILL_RUNNING)
        ? "it had not come back when the reply was cut off"
        : like
          ? `${this.named(like)} ran ${numberOfTimes(this.timesDone(like.entry.steps[like.at] as CommandStep))}`
          : "it did not get to its end";
      return `Something earlier in this reply may have done this already: ${how}.${since} Say yes only if it may be done now.`;
    }
    const last = first.runs.at(-1) as Run;
    const what = hasMore
      ? `Part of this (${clipped(sure.map(({ step }) => step.shown).join("; "), SHOWN_ARGUMENT_CHARS)})`
      : "This";
    const failed = isFailedToolResult(last.entry.resultText) ? " and failed" : "";
    return `${what} already ran ${numberOfTimes(this.timesDone(first.step))} in this reply${failed}.${since} Say yes only if it should run once more.`;
  }

  /** What was done, for a question about one that is put in another way. */
  private named({ entry, at }: Run): string {
    const isCommand = entry.toolName === TOOLS_DEF.runCommand;
    const step = entry.steps[at]?.shown ?? "";
    return clipped(isCommand ? step : `${step} ${entry.shownArgs}`, SHOWN_ARGUMENT_CHARS);
  }

  /** What has become of what was done, or what was done since, in sentences that follow others. */
  private sinceThen(again: readonly Again[], isForUser: boolean): string {
    const losing = again.filter(({ loses }) => loses.length > 0);
    if (losing.length > 0) {
      const names = [...new Set(losing.flatMap(({ loses }) => loses))];
      const isSure = losing.every(
        ({ step }) => step.clears.isCertain && step.clears.paths.length > 0,
      );
      const loses = ` Now it ${isSure ? "would also remove" : "may also replace"} what was made since`;
      if (isForUser)
        return `${loses}: ${names.slice(0, MOST_NAMED).join(", ")}${names.length > MOST_NAMED ? " and more" : ""}.`;
      // Names of files are for the user alone: the model may be on another computer.
      const all = losing.flatMap(({ step }) =>
        step.writesAnew ? step.writes.slice(0, 1) : step.clears.paths,
      );
      const places = [...new Set(all)].map((path) =>
        /(?:^|\/)\*$/.test(path) ? "the folders builds go to" : clipped(path, SHOWN_DONE_CHARS),
      );
      const more = places.length > MOST_NAMED ? " and other places" : "";
      return `${loses}${places.length > 0 ? ` in ${places.slice(0, MOST_NAMED).join(", ")}${more}` : ""}.`;
    }
    const from =
      Math.max(
        ...again.map(({ runs }) => this.entries.indexOf(runs.at(-1)?.entry as LedgerEntry)),
      ) + 1;
    const names = this.entries
      .slice(from)
      .slice(-SHOWN_DONE_SINCE)
      .map(({ steps }) =>
        clipped(steps.find(({ kind }) => kind !== "look")?.shown ?? "", SHOWN_DONE_CHARS),
      );
    return names.length === 0 ? "" : ` Since then this was done: ${names.join("; ")}.`;
  }

  /** Has to begin like a call that did not run, for the tool loop to count it as none. */
  private notRun({ again, hasMore }: Repeat, next: string): string {
    const earlier = [...new Set(again.map(({ runs }) => runs.at(-1)?.entry as LedgerEntry))];
    const when = earlier.some((entry) => entry.part <= this.lastHandedOver)
      ? ", before the hand-over to another computer"
      : "";
    const sure = again.filter((one) => one.isCertain);
    const named = clipped(sure.map(({ step }) => step.shown).join("; "), SHOWN_ARGUMENT_CHARS);
    const what =
      sure.length === 0
        ? `this may have been done earlier in this turn${when}, by a call that did not get to its end or was written in another way.`
        : `${hasMore ? `part of this (${named}) was ` : ""}already executed earlier in this turn${when}.`;
    const isOld = earlier.some((entry) => this.after(entry).length > 0);
    const results = earlier.map((entry) => entry.resultText).join("\n");
    return `Not run again: ${what}${this.sinceThen(again, false)} ${next}\nIts earlier result${isOld ? ", from before other things were done" : ""}: ${results}`;
  }

  /**
   * What the model taking over is told has been done, or null while the turn was not cut off: all
   * that is done once and for all, then the last steps, as far as there is room.
   */
  handOverNote(): string | null {
    if (this.part === 0) return null;
    // Of a test or a build made more than once, the last time. Anything else counts each time.
    const last = new Map(
      this.entries.map((entry, at) => [
        entry.steps.every(({ kind, remakes }) => kind === "look" || remakes)
          ? entry.steps.map(exactKey).join("\n")
          : at,
        entry,
      ]),
    );
    const all = [...last.values()];
    const isDeed = ({ steps }: LedgerEntry): boolean => steps.some(({ kind }) => kind === "deed");
    let left = MOST_NOTE_CHARS;
    const lines = new Map<LedgerEntry, string>();
    for (const entry of [...all.filter(isDeed), ...all.filter((one) => !isDeed(one)).reverse()]) {
      const isPartial = entry.steps.some(({ kind }, at) => kind !== "look" && !entry.ran[at]);
      const line = `${entry.toolName}(${clipped(entry.shownArgs, SHOWN_ARGUMENT_CHARS)}) -> ${JSON.stringify(clipped(entry.resultText, SHOWN_RESULT_CHARS))}${isPartial ? MAY_BE_PARTIAL : ""}`;
      left -= line.length + 5;
      if (left < 0) break;
      lines.set(entry, line);
    }
    const shown = all.filter((entry) => lines.has(entry));
    const more = all.length - shown.length;
    return [
      "These calls were ALREADY executed earlier in this turn, whichever computer was answering. Do NOT call them again:",
      ...shown.map((entry, at) => `${at + 1}. ${lines.get(entry)}`),
      ...(more > 0 ? [`and ${more} more before them, which may be looked up.`] : []),
      "Go on from there with what is still missing. A test, a check or a build may be run again once a file has been changed.",
    ].join("\n");
  }
}
