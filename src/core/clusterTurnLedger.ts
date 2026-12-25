import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { isCheckCommand, isCheckWords, simpleCommandsOf } from "./checkCommands.ts";
import { canonicalJson } from "./clusterFailover.ts";
import { isCodeRunTestsToolName } from "./ideBridge.ts";
import type { RepeatedCallRules } from "./openaiBackend.ts";
import { onlyReads } from "./permissions/requestsAndState.ts";
import { TOOLS_DEF } from "./permissions/toolsAndSets.ts";
import { formatToolError, isDeclinedOrRefusedToolResult } from "./sharedToolLoop.ts";
import { isReadOnlyWords } from "./shell.ts";

/**
 * What has been done in one reply whose model can change partway: a Home Cluster peer that
 * drops out hands the reply to the model on this computer, which may start the job again
 * from the top. Every change made in the reply is written down here, whichever model asked
 * for it, and once the reply has changed hands none of them runs a second time by itself.
 *
 * - A call that only looks always runs: its answer may have changed.
 * - A test, a check or a build runs again once a file may have changed since.
 * - Anything else gives back its earlier result. Asked for once more it is put to the user,
 *   where there is a way to ask; where there is none it stays blocked.
 *
 * While one model answers from start to end nothing here holds a call back.
 */

function commandOf(toolName: string, args: Record<string, unknown>): string | null {
  if (toolName !== TOOLS_DEF.runCommand) return null;
  const command = args["command"];
  return typeof command === "string" && command.trim() !== "" ? command.trim() : null;
}

/** True when a call only looks, so making it again after a hand-over is always safe. */
export function isReadOnlyClusterToolCall(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  return onlyReads(toolName, args);
}

/** A test, a check or a build: what is run again after every fix. */
function isCheckCall(toolName: string, args: Record<string, unknown>): boolean {
  const command = commandOf(toolName, args);
  return command === null ? isCodeRunTestsToolName(toolName) : isCheckCommand(command);
}

/** A pipe, and not "||". */
const PIPE = /(?<!\|)\|(?!\|)/;

/**
 * True when something is piped into a command that changes something: what comes before the
 * pipe then decides what is changed ("cat a.yaml | kubectl apply -f -").
 */
function feedsAChange(command: string, commands: readonly string[][]): boolean {
  const pipe = command.search(PIPE);
  if (pipe < 0) return false;
  const before = simpleCommandsOf(command.slice(0, pipe));
  return before === null || !commands.slice(before.length).every(isReadOnlyWords);
}

/**
 * What a call does, however it is worded: the reason given for it is not part of that. A
 * command line does each thing it changes, in the folder it changes to first; what only looks,
 * checks or shortens the output beside it ("npm run build && ./deploy.sh | tail") does not count.
 */
function actionsOf(toolName: string, args: Record<string, unknown>): string[] {
  const command = commandOf(toolName, args);
  if (command === null) {
    const rest = Object.entries(args).filter(([name]) => name !== "why" && name !== "reason");
    return [`${toolName}:${canonicalJson(Object.fromEntries(rest))}`];
  }
  const whole = [`${toolName}:${canonicalJson(command)}`];
  const commands = isCheckCommand(command) ? null : simpleCommandsOf(command);
  if (commands === null || feedsAChange(command, commands)) return whole;
  const actions: string[] = [];
  let folder: string[] = [];
  for (const words of commands) {
    if (words[0] === "cd") folder = [...folder, ...words];
    else if (!isReadOnlyWords(words) && !isCheckWords(words)) {
      actions.push(`${toolName}:${canonicalJson([folder, words])}`);
    }
  }
  return actions.length > 0 ? actions : whole;
}

/** One key for everything a call does. */
export function clusterToolDedupeKey(toolName: string, args: Record<string, unknown>): string {
  return actionsOf(toolName, args).join("\n");
}

/** Tools that can change a file a test or a build reads, besides those of a server or plugin. */
const CHANGES_FILES: ReadonlySet<string> = new Set([
  TOOLS_DEF.runCommand,
  TOOLS_DEF.writeFile,
  TOOLS_DEF.batchOrganize,
  TOOLS_DEF.tidyStorage,
  TOOLS_DEF.repairPart,
  TOOLS_DEF.startMission,
  TOOLS_DEF.spawnIsolatedWorker,
]);

function mayChangeFiles(toolName: string, args: Record<string, unknown>): boolean {
  if (isCheckCall(toolName, args)) return false;
  return CHANGES_FILES.has(toolName) || /^(?:mcp|plugin|skill|workflow):/.test(toolName);
}

/** How a call reads that never ran: the rules, the user or a stop held it back. */
const HELD_BACK =
  /^(?:Not run(?: again)?:|Not done(?::|, and not (?:asked|approved))|Too many steps for one reply\b|Schema validation rejected\b)/;

function wasHeldBack(resultText: string): boolean {
  return isDeclinedOrRefusedToolResult(resultText) || HELD_BACK.test(resultText);
}

function asText(result: unknown): string {
  return typeof result === "string" ? result : (JSON.stringify(result ?? "") ?? "");
}

function argumentsOf(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

/** How much of one argument and of one result the next model is shown again. */
const SHOWN_ARGUMENT_CHARS = 200;
const SHOWN_RESULT_CHARS = 400;

function clipped(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** What the user is told when a call that already ran is put to them. */
const ALREADY_RAN_REASON =
  "This already ran once in this reply, which moved from one of your PCs to another partway. Say yes only if it should run a second time.";

interface LedgerEntry {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly resultText: string;
  readonly actions: readonly string[];
  /** A file may have changed since, so the same test or build can come out differently. */
  filesChangedSince: boolean;
  /** The model has been given the earlier result once and knows how to get a second run. */
  told: boolean;
  /** It ran before the reply last changed hands. */
  beforeHandOver: boolean;
}

/** Has to begin like a call that did not run, for the tool loop to count it as none. */
function notRunAgain(earlier: readonly LedgerEntry[], next: string): string {
  const when = earlier.some((entry) => entry.beforeHandOver)
    ? ", before the hand-over to another computer"
    : "";
  const results = earlier.map((entry) => entry.resultText).join("\n");
  return `Not run again: already executed earlier in this turn${when}. ${next}\nIts earlier result: ${results}`;
}

export class ClusterTurnLedger {
  /** Keyed by what each call does; the most recent run last. */
  private readonly entries = new Map<string, LedgerEntry>();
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
    if ((another || (peerDropped && this.peerTookPart)) && this.entries.size > 0) {
      this.changedHands = true;
      for (const entry of this.entries.values()) entry.beforeHandOver = true;
    }
    this.answeredBy = by;
  }

  /** Writes down what a call did. One that only looks, or was held back, changed nothing. */
  record(toolName: string, args: Record<string, unknown>, result: unknown): void {
    const resultText = asText(result);
    if (isReadOnlyClusterToolCall(toolName, args) || wasHeldBack(resultText)) return;
    if (mayChangeFiles(toolName, args)) {
      for (const entry of this.entries.values()) entry.filesChangedSince = true;
    }
    const actions = actionsOf(toolName, args);
    const key = actions.join("\n");
    this.entries.delete(key);
    this.entries.set(key, {
      toolName,
      args,
      resultText,
      actions,
      filesChangedSince: false,
      told: false,
      beforeHandOver: false,
    });
  }

  /**
   * The earlier calls that keep this one from running by itself: together they did all it
   * would do. Empty when it may run.
   */
  private earlierRuns(toolName: string, args: Record<string, unknown>): LedgerEntry[] {
    if (!this.changedHands) return [];
    const newestFirst = [...this.entries.values()].reverse();
    const found = new Set<LedgerEntry>();
    for (const action of actionsOf(toolName, args)) {
      const earlier = newestFirst.find((entry) => entry.actions.includes(action));
      if (!earlier || (earlier.filesChangedSince && isCheckCall(toolName, args))) return [];
      found.add(earlier);
    }
    return [...found];
  }

  /** True when this call has already been made in this reply and may not simply run again. */
  isHeldRepeat(toolName: string, args: Record<string, unknown>): boolean {
    return (
      !isReadOnlyClusterToolCall(toolName, args) && this.earlierRuns(toolName, args).length > 0
    );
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
    if (isReadOnlyClusterToolCall(toolName, args) || rules?.onlyLooks(toolName) === true) {
      return run();
    }
    const earlier = this.earlierRuns(toolName, args);
    const isRepeat = earlier.length > 0;
    if (isRepeat && (!rules || earlier.some((entry) => !entry.told))) {
      for (const entry of earlier) entry.told = true;
      return notRunAgain(
        earlier,
        rules
          ? "Go on with what is still missing. Only if the user wants it done a second time, make the same call again: they are asked first."
          : "There is no way to ask the user about a second run here. Go on with what is still missing, and tell them it was done once.",
      );
    }
    let result: unknown;
    try {
      result = await (isRepeat && rules ? rules.askFirst(ALREADY_RAN_REASON, run) : run());
    } catch (error) {
      // It may have done part of its work before it failed.
      this.record(toolName, args, formatToolError(error));
      throw error;
    }
    this.record(toolName, args, result);
    return isRepeat && wasHeldBack(asText(result))
      ? notRunAgain(earlier, "A second run was not approved. Do not ask for it again.")
      : result;
  }

  /** What the model taking over is told has been done, or null while nothing changed hands. */
  handOverNote(): string | null {
    if (!this.changedHands) return null;
    const done = [...this.entries.values()].map((entry, at) => {
      const args = JSON.stringify(entry.args, (_name, value: unknown) =>
        typeof value === "string" ? clipped(value, SHOWN_ARGUMENT_CHARS) : value,
      );
      return `${at + 1}. ${entry.toolName}(${args}) -> ${JSON.stringify(clipped(entry.resultText, SHOWN_RESULT_CHARS))}`;
    });
    return [
      "These calls were ALREADY executed earlier in this turn, whichever computer was answering. Do NOT call them again:",
      ...done,
      "Go on from there with what is still missing. A test, a check or a build may be run again once a file has been changed.",
    ].join("\n");
  }
}
