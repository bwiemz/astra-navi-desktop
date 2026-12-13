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
 * Whether a call changes anything on his machines. Reads and dry runs do not. Used to
 * decide if a run of calls is worth offering to save.
 */
export function callChangedSomething(
  tool: string,
  args: Readonly<Record<string, unknown>>,
): boolean {
  const command = typeof args["command"] === "string" ? args["command"] : "";
  switch (tool) {
    case TOOLS.runCommand:
      return !isReadOnlyCommand(command);
    case TOOLS.remote: {
      const action = args["action"];
      if (action === "write_file" || action === "send_file" || action === "restore") return true;
      // A remote machine runs a POSIX shell, whatever this PC runs.
      return action === "run" && !isReadOnlyCommand(command, false);
    }
    case TOOLS.writeFile:
    case TOOLS.operate:
      return true;
    case TOOLS.batchOrganize:
      return args["dryRun"] === false;
    default:
      return false;
  }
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

  record(input: {
    tool: string;
    args: unknown;
    ok: boolean;
    asked: boolean;
    before: LatchState;
    after: LatchState;
    /** A saved task he approved ran: it counts as one of his own machines' tools, not as foreign text. */
    ownMachine?: boolean;
  }): JournalEntry {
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
    if ((input.ok && isForeign) || turnedOnLatch) this.foreign.push(input.tool);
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
