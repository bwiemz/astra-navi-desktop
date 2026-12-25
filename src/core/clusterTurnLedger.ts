import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { canonicalJson } from "./clusterFailover.ts";
import type { CommandKind } from "./commandKinds.ts";
import { commandSteps, isAbsoluteFolder, type CommandStep } from "./commandSteps.ts";
import { isCodeRunTestsToolName } from "./ideBridge.ts";
import type { RepeatedCallRules } from "./openaiBackend.ts";
import { onlyReads } from "./permissions/requestsAndState.ts";
import { TOOLS_DEF } from "./permissions/toolsAndSets.ts";
import { formatToolError, isDeclinedOrRefusedToolResult } from "./sharedToolLoop.ts";

/**
 * What has been done in one reply whose model can change partway: a Home Cluster peer that
 * drops out hands the reply to the model on this computer, which may start the job again
 * from the top. Every change made in the reply is written down here, whichever model asked
 * for it, and once the reply has changed hands none of them runs a second time by itself.
 *
 * - What only looks always runs: its answer may have changed.
 * - A test, a check or a build runs again once anything was done after it.
 * - Anything else gives back its earlier result. Asked for once more, or once the model now
 *   answering has done something since, it is put to the user, where there is a way to ask;
 *   where there is none it stays blocked.
 * - A command that only may have run, in a line that did not get to its end, is put to the user.
 *
 * A command line is taken apart for this: each command in it is a step of its own. While one
 * model answers from start to end nothing here holds a call back.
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
    ? { toolName: inner, args: argumentsOf(args["arguments"]) }
    : { toolName, args };
}

/** True when a call only looks, so making it again after a hand-over is always safe. */
export function isReadOnlyClusterToolCall(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  return toolName === TOOL_SEARCH || onlyReads(toolName, args);
}

/** What a call does, step by step. The reason given for it is not part of that. */
function stepsOf({ toolName, args }: Call): readonly CommandStep[] {
  const command = args["command"];
  if (toolName === TOOLS_DEF.runCommand && typeof command === "string" && command.trim() !== "") {
    const steps = commandSteps(command);
    return isReadOnlyClusterToolCall(toolName, args)
      ? steps.map((step) => ({ ...step, kind: "look" }))
      : steps;
  }
  const kind: CommandKind = isReadOnlyClusterToolCall(toolName, args)
    ? "look"
    : isCodeRunTestsToolName(toolName)
      ? "again"
      : "change";
  const told = Object.entries(args).filter(([name]) => name !== "why" && name !== "reason");
  const file = {
    does: `${toolName}:${canonicalJson(Object.fromEntries(told))}`,
    folder: "",
  };
  return [{ ...file, file, kind, input: "", needs: "nothing", shown: toolName }];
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

/** How a call reads that never ran: the rules, the user or a stop held it back. */
const HELD_BACK =
  /^(?:Not run(?: again)?:|Not done(?::|, and not (?:asked|approved))|Not looked up:|It was not run:|Cancelled before running|Too many steps for one reply\b|Schema validation rejected\b|Loop guard halted\b|\[DRY-RUN\]|That failed: (?:blocked by CARE\b|cancelled by vHarness\b|capability grant expired\b|Direct writes to\b|Tier-3 action denied\b|tool execution blocked by vHarness\b))/;

function wasHeldBack(resultText: string): boolean {
  return isDeclinedOrRefusedToolResult(resultText) || HELD_BACK.test(resultText);
}

/** How a command line reads that did not come to an ordinary end. */
const CUT_OFF = /^(?:It was stopped\b|That failed\b|Already started\b)/;
const EXIT_CODE = /^Exit code (\S+)/;

/**
 * For each step of a call, whether it has certainly been run, going by how the call ended.
 * A line that failed says only that: which of its commands did, and so which came after that
 * one, is not known.
 */
function certainlyRun(steps: readonly CommandStep[], resultText: string): boolean[] {
  const code = EXIT_CODE.exec(resultText)?.[1] ?? "0";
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

function clipped(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** What the user is told when something that already ran is put to them. */
const ALREADY_RAN_REASON =
  "This already ran once in this reply, which moved from one of your PCs to another partway. Say yes only if it should run a second time.";
/** The same when it is not certain that it did. */
const MAY_HAVE_RUN_REASON =
  "An earlier command line in this reply may have done this already: it did not get to its end, or was written in another way. Say yes only if it may be done now.";

const NOT_APPROVED =
  "The user was asked and it was not approved. Do not ask for it again, and go on with what is still missing.";
/** Follows a call in the hand-over note whose later commands may not have been reached. */
const MAY_BE_PARTIAL = " [not all of it may have been run: look before doing the rest]";

interface LedgerEntry extends Call {
  readonly resultText: string;
  readonly steps: readonly CommandStep[];
  /** For each step, whether it was certainly run. */
  readonly ran: readonly boolean[];
  /** Something was done after it, so the same test or build can come out differently. */
  doneSince: boolean;
  /** The same, by the model that answers now. */
  doneSinceHandOver: boolean;
  /** The model has been given the earlier result once and knows how to get a second run. */
  told: boolean;
  /** It ran before the reply last changed hands. */
  beforeHandOver: boolean;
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
  const isSameFile =
    earlier.file.does === now.file.does && mayBeOneFolder(earlier.file.folder, now.file.folder);
  return isSameFile ? "maybe" : "no";
}

export class ClusterTurnLedger {
  /** The most recent run last. */
  private readonly entries: LedgerEntry[] = [];
  /** What the user said no to when he was asked about a second run. */
  private readonly refused: CommandStep[] = [];
  private answeredBy: "cluster" | "local" | null = null;
  private peerTookPart = false;
  private changedHands = false;

  /**
   * Notes which model answers from here on. The reply has changed hands when that is another
   * one than before, or when the peer dropped out again (`peerDropped`), provided something
   * had been done by then. A peer that never answered at all leaves an ordinary local reply.
   */
  answering(by: "cluster" | "local", { peerDropped = false } = {}): void {
    if (by === "cluster") this.peerTookPart = true;
    const another = this.answeredBy !== null && this.answeredBy !== by;
    if ((another || (peerDropped && this.peerTookPart)) && this.entries.length > 0) {
      this.changedHands = true;
      for (const entry of this.entries) {
        entry.beforeHandOver = true;
        entry.doneSinceHandOver = false;
      }
    }
    this.answeredBy = by;
  }

  /** Writes down what a call did. One that only looks, or was held back, changed nothing. */
  record(toolName: string, args: Record<string, unknown>, result: unknown): void {
    const resultText = asText(result);
    if (wasHeldBack(resultText)) return;
    const call = realCall(toolName, args);
    const steps = stepsOf(call);
    if (steps.every((step) => step.kind === "look")) return;
    for (const entry of this.entries) {
      entry.doneSince = true;
      entry.doneSinceHandOver = true;
    }
    this.entries.push({
      ...call,
      resultText,
      steps,
      ran: certainlyRun(steps, resultText),
      doneSince: false,
      doneSinceHandOver: false,
      told: false,
      beforeHandOver: false,
    });
  }

  /** The last call that did the same as `step`, and whether it certainly did. */
  private lastRun(step: CommandStep): { entry: LedgerEntry; isCertain: boolean } | null {
    let maybe: LedgerEntry | null = null;
    for (const entry of this.entries.toReversed()) {
      for (const [at, earlier] of entry.steps.entries()) {
        const same = earlier.kind === "look" ? "no" : sameStep(earlier, step);
        if (same === "yes" && entry.ran[at] === true) return { entry, isCertain: true };
        if (same !== "no") maybe ??= entry;
      }
    }
    return maybe === null ? null : { entry: maybe, isCertain: false };
  }

  /** What was done before of what this call would do, or null when it may run. */
  private repeatIn(call: Call): Repeat | null {
    if (!this.changedHands) return null;
    const steps = stepsOf(call);
    const changes = steps.filter(isDeed);
    if (changes.length === 0) {
      const checks = steps.filter((step) => step.kind === "again");
      const last = checks.map((step) => this.lastRun(step));
      const isUnchanged = last.every((run) => run?.isCertain === true && !run.entry.doneSince);
      if (checks.length === 0 || !isUnchanged) return null;
      const earlier = new Set(last.flatMap((run) => (run ? [run.entry] : [])));
      return { earlier: [...earlier], again: checks, ran: checks, hasMore: false };
    }
    const earlier = new Set<LedgerEntry>();
    const again: CommandStep[] = [];
    const ran: CommandStep[] = [];
    for (const step of changes) {
      const last = this.lastRun(step);
      if (!last) continue;
      earlier.add(last.entry);
      again.push(step);
      if (last.isCertain) ran.push(step);
    }
    if (again.length === 0) return null;
    // Beside what certainly ran, what only may have is still to be seen to on its own.
    const done = ran.length > 0 ? ran : again;
    return { earlier: [...earlier], again, ran, hasMore: done.length < changes.length };
  }

  /** True when this call has already been made in this reply and may not simply run again. */
  isHeldRepeat(toolName: string, args: Record<string, unknown>): boolean {
    return this.repeatIn(realCall(toolName, args)) !== null;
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
    const args = argumentsOf(params);
    const call = realCall(toolName, args);
    if (isReadOnlyClusterToolCall(call.toolName, call.args)) return run();
    if (rules?.onlyLooks(call.toolName) === true) return run();
    const repeat = this.repeatIn(call);
    if (repeat) {
      const held = this.heldBack(repeat, rules !== undefined);
      if (held !== null) return held;
    }
    const wasStopped = rules?.watchCall() ?? (() => false);
    const reason = repeat && repeat.ran.length > 0 ? ALREADY_RAN_REASON : MAY_HAVE_RUN_REASON;
    let result: unknown;
    try {
      result = await (repeat && rules ? rules.askFirst(reason, run) : run());
    } catch (error) {
      // It may have done part of its work before it failed.
      if (!wasStopped()) this.record(toolName, args, formatToolError(error));
      throw error;
    }
    if (!wasStopped()) this.record(toolName, args, result);
    if (!repeat || !SAID_NO.test(asText(result))) return result;
    // However it is written the next time: he is not asked about it again in this reply.
    this.refused.push(...repeat.again);
    return this.notRun(repeat, NOT_APPROVED);
  }

  /** What the model is told in place of running a repeat; null when the user is to be asked. */
  private heldBack(repeat: Repeat, canAsk: boolean): string | null {
    const { earlier, again, ran, hasMore } = repeat;
    const isCertain = ran.length > 0;
    if (!canAsk) {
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
    // Something done since makes the earlier result an old one, which settles nothing.
    const isOpen = (entry: LedgerEntry): boolean =>
      entry.told || (entry.doneSinceHandOver && !hasMore);
    if (!isCertain || earlier.every(isOpen)) return null;
    for (const entry of earlier) entry.told = true;
    return this.notRun(
      repeat,
      hasMore
        ? "Run what is still missing in a call of its own. Only if the user wants all of this line done, that part a second time too, make the same call again: they are asked first."
        : "Go on with what is still missing. Only if the user wants it done a second time, make the same call again: they are asked first.",
    );
  }

  /** Has to begin like a call that did not run, for the tool loop to count it as none. */
  private notRun({ earlier, ran, hasMore }: Repeat, next: string): string {
    const when = earlier.some((entry) => entry.beforeHandOver)
      ? ", before the hand-over to another computer"
      : "";
    const named = clipped(ran.map((step) => step.shown).join("; "), SHOWN_ARGUMENT_CHARS);
    const what =
      ran.length === 0
        ? `this may have been done earlier in this turn${when}, by a command line that did not get to its end or was written in another way.`
        : `${hasMore ? `part of this (${named}) was ` : ""}already executed earlier in this turn${when}.`;
    const isOld = earlier.some((entry) => entry.doneSince);
    const results = earlier.map((entry) => entry.resultText).join("\n");
    return `Not run again: ${what} ${next}\nIts earlier result${isOld ? ", from before other things were done" : ""}: ${results}`;
  }

  /** What the model taking over is told has been done, or null while nothing changed hands. */
  handOverNote(): string | null {
    if (!this.changedHands) return null;
    // Of what was done twice, the last time.
    const last = new Map(this.entries.map((entry) => [keyOf(entry.toolName, entry.steps), entry]));
    const done = [...last.values()].map((entry, at) => {
      const args = JSON.stringify(entry.args, (_name, value: unknown) =>
        typeof value === "string" ? clipped(value, SHOWN_ARGUMENT_CHARS) : value,
      );
      const isPartial = entry.steps.some(({ kind }, step) => kind !== "look" && !entry.ran[step]);
      const result = JSON.stringify(clipped(entry.resultText, SHOWN_RESULT_CHARS));
      return `${at + 1}. ${entry.toolName}(${args}) -> ${result}${isPartial ? MAY_BE_PARTIAL : ""}`;
    });
    return [
      "These calls were ALREADY executed earlier in this turn, whichever computer was answering. Do NOT call them again:",
      ...done,
      "Go on from there with what is still missing. A test, a check or a build may be run again once a file has been changed.",
    ].join("\n");
  }
}
