import { isReadOnlyCommand } from "./shell.ts";
import { FOREIGN_TEXT_TOOLS, OWN_MACHINE_TOOLS } from "./savedTasks.ts";
import { TOOLS } from "./permissions.ts";

/** The ways outside text can have got into this conversation, one latch each. */
export type TaintLatch = "outsideText" | "visual" | "audio" | "contextPulse" | "mcp";
export type LatchState = Readonly<Record<TaintLatch, boolean>>;

const LATCHES: readonly TaintLatch[] = ["outsideText", "visual", "audio", "contextPulse", "mcp"];

/** One tool call of this conversation, with its arguments exactly as she gave them. */
export interface JournalEntry {
  seq: number;
  tool: string;
  args: Readonly<Record<string, unknown>>;
  ok: boolean;
  asked: boolean;
  changed: boolean;
  latchesTurnedOn: readonly TaintLatch[];
  /** Which of his messages this call answered (counts up from 1). */
  request: number;
  at: number;
}

const FOREIGN_PREFIXES = ["mcp:", "plugin:", "workflow:", "skill:"];

/**
 * Tools that only read, whatever they are given. A saved task's step may be approved under
 * "let her look first" and marked "only looks" only when it is provably read-only, so this
 * list holds only tools whose handlers were read for it; any tool not here counts as one
 * that changes something, and is covered by his one high-impact OK.
 * - read_file: opens the file read-only and returns its start (an audit line is logged).
 * - find_files: runs `fd` / `rg` with `--` before the user's words, then `stat`s what they list.
 * - recall: searches her notes, past conversations or episodes; it writes nothing.
 * - self_check: looks for installed programs, the disk and whether the web answers.
 * - calculate: works out a sum in memory.
 * - find_apps: lists the installed applications and ranks them by name.
 * - ship_status: reads processor, memory, disk, graphics and battery figures.
 * Left off on purpose: `weather` (asks a server on the web), `windows`, `remote`, `reminders`,
 * `missions` (some of their actions change things) and every other tool.
 */
export const ONLY_LOOKS_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.readFile,
  TOOLS.findFiles,
  TOOLS.recall,
  TOOLS.selfCheck,
  TOOLS.calculate,
  TOOLS.findApps,
  TOOLS.shipStatus,
]);

/** Remote actions that only read: which machines there are, a file there, the kept copies. */
const REMOTE_ONLY_LOOKS: ReadonlySet<unknown> = new Set(["list", "read_file", "backups"]);

/**
 * Whether a call is provably read-only: a tool on `ONLY_LOOKS_TOOLS`, a `run_command` whose
 * command only reads by the shell's own rule (read the way the machine that runs it will:
 * `windows`, default this PC), or a `remote` step that lists, reads a file, lists the kept
 * copies, or runs a command that only reads (by POSIX rules: remote machines run a POSIX
 * shell, whatever this PC runs). Everything else may change something.
 */
export function callOnlyLooks(
  tool: string,
  args: Readonly<Record<string, unknown>>,
  options: { windows?: boolean } = {},
): boolean {
  if (ONLY_LOOKS_TOOLS.has(tool)) return true;
  const command = typeof args["command"] === "string" ? args["command"] : "";
  if (tool === TOOLS.runCommand) {
    return command.trim() !== "" && isReadOnlyCommand(command, options.windows);
  }
  if (tool === TOOLS.remote) {
    const action = args["action"];
    if (REMOTE_ONLY_LOOKS.has(action)) return true;
    return action === "run" && command.trim() !== "" && isReadOnlyCommand(command, false);
  }
  return false;
}

/**
 * Whether a call may change anything on his machines: anything not provably read-only (see
 * `callOnlyLooks`), a dry run included. Used to decide if a run of calls is worth offering
 * to save, and which of a saved task's steps need his OK.
 */
export function callChangedSomething(
  tool: string,
  args: Readonly<Record<string, unknown>>,
  options: { windows?: boolean } = {},
): boolean {
  return !callOnlyLooks(tool, args, options);
}

/** Reads her taint latches into one plain record. */
export function brainLatchState(b: {
  readOutsideText: boolean;
  visualTaint: unknown;
  audioTaint: boolean;
  contextPulseTaint: boolean;
  mcpTaint: boolean;
}): LatchState {
  return {
    outsideText: b.readOutsideText,
    visual: b.visualTaint !== null && b.visualTaint !== undefined,
    audio: b.audioTaint,
    contextPulse: b.contextPulseTaint,
    mcp: b.mcpTaint,
  };
}

function asArgs(args: unknown): Readonly<Record<string, unknown>> {
  return typeof args === "object" && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

/** One tool call as the journal is told of it. */
export interface JournalCall {
  tool: string;
  args: unknown;
  ok: boolean;
  asked: boolean;
  before: LatchState;
  after: LatchState;
  /** A saved task he approved ran: it counts as one of his own machines' tools, not as foreign text. */
  ownMachine?: boolean;
  /**
   * This call itself noted outside text, a picture of the screen or sound. A latch turns on
   * only once, so after the first read the latches alone cannot tell a later call's text.
   */
  notedOutside?: boolean;
}

/**
 * What she did in this conversation, in full, and where any outside text came from.
 * Her per-reply record cuts inputs short and resets every reply, so it cannot be replayed;
 * this one keeps whole arguments. It lives in memory only and is never written to disk.
 */
export class SavedTaskJournal {
  private readonly cap: number;
  private readonly now: () => number;
  private list: JournalEntry[] = [];
  private seq = 0;
  private request = 0;
  private offered = false;
  /** Latches already seen on, so each is attributed once. */
  private accounted = new Set<TaintLatch>();
  /** Foreign sources in the order seen. Kept apart from the entries so the cap cannot forget one. */
  private foreign: string[] = [];

  constructor(options: { cap?: number; now?: () => number } = {}) {
    this.cap = options.cap ?? 200;
    this.now = options.now ?? Date.now;
  }

  /** A new message from him (not an event, correction or retry) began. */
  noteUserRequest(): void {
    this.request += 1;
    this.offered = false;
  }

  /** Latches that turned on between calls cannot be pinned on a tool. */
  noteLatches(state: LatchState): void {
    for (const latch of LATCHES) {
      if (!state[latch] || this.accounted.has(latch)) continue;
      this.accounted.add(latch);
      this.foreign.push(`unattributed:${latch}`);
    }
  }

  /**
   * Something that came in while no tool ran (a notification, a job's output, a picture of
   * the screen, sound) was told to her. Whatever the latches already say, it is text from
   * outside his own machines: recorded as `event:<kind>`, told to him in plain words.
   */
  noteEvent(kind: string): void {
    this.foreign.push(`event:${kind}`);
  }

  record(input: JournalCall): JournalEntry {
    const { turnedOn, args } = this.account(input);
    const entry: JournalEntry = {
      seq: ++this.seq,
      tool: input.tool,
      args,
      ok: input.ok,
      asked: input.asked,
      changed: callChangedSomething(input.tool, args),
      latchesTurnedOn: turnedOn,
      request: this.request,
      at: this.now(),
    };
    this.list.push(entry);
    if (this.list.length > this.cap) this.list = this.list.slice(this.list.length - this.cap);
    return entry;
  }

  /**
   * A call that belongs to no request (his edit cut it off and it came back once the edit's
   * answer had begun): it is filed under none, but where its outside text came from is kept as
   * for any call.
   */
  noteUnfiled(input: JournalCall): void {
    this.account(input);
  }

  /** Where a call's outside text came from, attributed once. */
  private account(input: JournalCall): {
    turnedOn: TaintLatch[];
    args: Readonly<Record<string, unknown>>;
  } {
    // Anything already on before this call began was not this call's doing.
    this.noteLatches(input.before);
    const turnedOn = LATCHES.filter((l) => input.after[l] && !input.before[l]);
    for (const l of LATCHES) if (input.after[l]) this.accounted.add(l);
    const args = asArgs(input.args);
    const ownMachine = input.ownMachine === true || OWN_MACHINE_TOOLS.has(input.tool);
    const isForeign =
      !ownMachine &&
      (FOREIGN_TEXT_TOOLS.has(input.tool) ||
        FOREIGN_PREFIXES.some((p) => input.tool.startsWith(p)));
    const turnedOnLatch = !ownMachine && turnedOn.length > 0;
    const notedOutside = !ownMachine && input.notedOutside === true;
    if ((input.ok && isForeign) || turnedOnLatch || notedOutside) this.foreign.push(input.tool);
    return { turnedOn, args };
  }

  /**
   * Drops each request with a call that holds what is erased, whole: a task saved from the rest
   * of its calls would miss a step. Where text came from is kept, so nothing is trusted more.
   */
  eraseHolding(holds: (args: string) => boolean): void {
    const gone = new Set(
      this.list.filter((e) => holds(JSON.stringify(e.args))).map((e) => e.request),
    );
    if (gone.size > 0) this.list = this.list.filter((e) => !gone.has(e.request));
  }

  entries(): readonly JournalEntry[] {
    return this.list;
  }

  sinceLastRequest(): readonly JournalEntry[] {
    return this.list.filter((e) => e.request === this.request);
  }

  /** Whether any latch has turned on at any point this conversation. */
  anyOutsideText(): boolean {
    return this.accounted.size > 0;
  }

  /** Where text from outside his own machines came from; empty means saving is allowed. */
  foreignTaintSources(): string[] {
    return [...new Set(this.foreign)];
  }

  markOffered(): void {
    this.offered = true;
  }

  offeredForRequest(): boolean {
    return this.offered;
  }

  clear(): void {
    this.list = [];
    this.seq = 0;
    this.request = 0;
    this.offered = false;
    this.accounted.clear();
    this.foreign = [];
  }
}
