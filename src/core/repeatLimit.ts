import type { ChatSessionModelFunctions } from "node-llama-cpp";
import {
  argumentsOf,
  isReadOnlyClusterToolCall,
  realCall,
  toolCallKind,
  type Call,
} from "./callKinds.ts";
import { canonicalJson } from "./clusterFailover.ts";
import { commandSteps } from "./commandSteps.ts";
import { TOOLS_DEF } from "./permissions/toolsAndSets.ts";

/**
 * What is known of a call that makes a second one harmless:
 *
 * - "looks", "moves about": it changes nothing, or only which part of a page is seen.
 * - "comes out the same": a test, a build, an edit, a volume, a window in front. It is worth
 *   another run once something else was done.
 * - "a program": a script or a tool whose words name nothing that is sent or paid. It may do what
 *   the files say, so it is worth another run as often as a file was written.
 * - "a command": as before, but its words name such a thing (`Deed`). It may still be the script he
 *   wants to work, so it runs again after a change, `MAX_RUNS_OF_A_COMMAND` times in all.
 * - undefined: nothing. It may pay, send or order, and would do so again.
 */
export type Harmless =
  | "looks"
  | "moves about"
  | "comes out the same"
  | "a program"
  | "a command"
  | undefined;

/** A function as the guard before it hands it on: with what the loop that calls it has to know, too. */
export type GuardedFunction = ChatSessionModelFunctions[string] & {
  /** True for a connector's tool whose own server says that it changes something. */
  readonly isDeclaredToChange?: (tool: string) => boolean;
};

/** How often a command that may send or pay runs in one turn when he gave no higher number. */
const MAX_RUNS_OF_A_COMMAND = 3;

/**
 * A connector's tool that is named for reading and for nothing more: `get_run`, `listPages`,
 * `next_page`. "get_or_create" does more, "read_to" speaks, and "list_item" may put one up for sale.
 */
const NAMED_FOR_READING_RE =
  /^(?:(?:get|read|search|find|fetch|describe|lookup|view|inspect)(?![a-z])(?!\w*(?:_(?:and|or|then|replace|to)(?![a-z])|(?:And|Or|Then|Replace|To)(?![a-z])))|list(?:$|(?![a-z])\w*s$)|(?:check_?)?status$)/;
/** Of a browser: a picture or a list of what is on the page, and waiting for it. */
const NAMED_FOR_WATCHING_RE =
  /^(?:browser_)?(?:(?:take_)?(?:snapshot|screenshot)|wait(?:_for)?(?:_\w+)?|console_messages|network_requests)$/;
const PRESSES_RE = /^(?:browser_)?press(?:_?key)?$/;
/** Keys that go from one field or place on a page to another. */
const GOES_THERE_RE = /^(?:shift\+)?(?:tab|(?:arrow_?)?(?:up|down|left|right)|page_?(?:up|down)|home|end)$/i;
/** Clicks and keys: what they come to depends on what is on the screen by then. */
const HANDS_RE = /(?:^|_)(?:click|double_?click|press(?!_button)|key|type|tap|hover|drag|select|fill|navigate|go_?back)(?:$|_)/;
const NAMED_FOR_TURNING_PAGES_RE = /^(?:(?:next|prev|previous)_?page|page_?(?:down|up)|scroll(?:_?(?:down|up))?)$/i;

const FILE_TOOLS: ReadonlySet<string> = new Set([
  TOOLS_DEF.writeFile, "edit_file", "patch_file", "apply_patch", "delete_file", "remove_file",
  "move_file", "rename_file", "mkdir", "batch_organize", "tidy_storage", "repair_part",
]); // prettier-ignore

/** The name of a connector's tool without where it comes from: `mcp:slack.slack_get_users`. */
function plainName(toolName: string): string {
  const [from = "", name = from] = toolName.split(/[.:/]|__/).slice(-2);
  return name !== from && name.startsWith(`${from}_`) ? name.slice(from.length + 1) : name;
}

function harmlessBecause(call: Call, isDeclaredToChange: (toolName: string) => boolean): Harmless {
  const { toolName, args } = call;
  if (isReadOnlyClusterToolCall(toolName, args)) return "looks";
  if (toolName === TOOLS_DEF.runCommand) {
    const more = commandSteps(String(args["command"] ?? "")).filter(({ kind }) => kind !== "look");
    if (more.length === 0) return "looks";
    if (more.every(({ kind, remakes }) => kind === "work" && remakes)) return "comes out the same";
    // Pushing again sends what was committed since, and otherwise nothing.
    return more.every(({ deed }) => deed === null || deed.name === "git push") ? "a program" : "a command";
  }
  const kind = toolCallKind(call);
  if (kind === "look") return "looks";
  // What a server declares about its tool stands above what the tool is called.
  if (isDeclaredToChange(toolName)) return undefined;
  const name = plainName(toolName);
  if (NAMED_FOR_READING_RE.test(name) || NAMED_FOR_WATCHING_RE.test(name)) return "looks";
  if (NAMED_FOR_TURNING_PAGES_RE.test(name)) return "moves about";
  if (PRESSES_RE.test(name) && GOES_THERE_RE.test(String(args["key"] ?? args["keys"] ?? ""))) return "moves about";
  if (kind === "again") return toolName === TOOLS_DEF.operate ? "moves about" : "comes out the same";
  return FILE_TOOLS.has(toolName) ? "comes out the same" : undefined;
}

/** A button that sends, orders or pays. */
const COMMITS_RE =
  /\b(?:send|submit|post|publish|pay|buy|order|purchase|book|checkout|check out|donate|transfer|senden|absenden|kaufen|bestellen|bezahlen|buchen|überweisen|envoyer|acheter|payer|commander|enviar|comprar|pagar)\b|送信|投稿|購入|注文|支払|发送|發送|提交|购买|購買|支付|下单/iu;

/**
 * A click or a key, by which a longer job goes on ("Next" is pressed on every page of a set-up), or
 * a note, which is there once however often it is saved.
 */
export function mayGoAgain(tool: string, params: Record<string, unknown>): boolean {
  if (tool === TOOLS_DEF.remember) return true;
  if (tool !== TOOLS_DEF.operate && tool !== "workspace_action" && !HANDS_RE.test(plainName(tool))) return false;
  return !Object.values(params).some((value) => typeof value === "string" && COMMITS_RE.test(value));
}

/**
 * What makes two calls the same one. The reason given for a call is not part of what it does, nor
 * is a stray `level` part of "next song".
 */
export function sameCallKey(tool: string, params: unknown): string {
  const { toolName, args } = realCall(tool, argumentsOf(params));
  const action = args["action"];
  if (toolName === TOOLS_DEF.sound && typeof action === "string") {
    return action === "set_volume" ? `sound:set_volume:${String(args["level"])}` : `sound:${action}`;
  }
  const told = Object.entries(args).filter(([name]) => name !== "why" && name !== "reason");
  return `${toolName}:${canonicalJson(Object.fromEntries(told))}`;
}

interface MadeCall {
  readonly key: string;
  /** A change made over again is a part of a loop, and no reason to run anything else again. */
  readonly isNew: boolean;
  readonly writesFiles: boolean;
}

/** Why a call is not made again, and what to do instead. Quotes no earlier answer: it is no new one. */
export function usedUp(tool: string, times: number): string {
  return (
    `the same "${tool}" action already succeeded ${times} time(s), and was not asked for more often. ` +
    "Go on to the next step, or tell the user how often it really ran, no more. Should he want it again, he can say so."
  );
}

/**
 * How often a call may be made in one turn: as often as `timesAskedFor` tells, whatever ran in
 * between. Only what is known to be harmless (`Harmless`) may be made more often. A try that failed
 * or was declined is none that was made.
 */
export class RepeatLimit {
  private readonly made: MadeCall[] = [];
  private readonly timesAskedFor: (tool: string, params: Record<string, unknown>) => number;
  private readonly isDeclaredToChange: (tool: string) => boolean;

  constructor(
    timesAskedFor: (tool: string, params: Record<string, unknown>) => number,
    isDeclaredToChange: (tool: string) => boolean = () => false,
  ) {
    this.timesAskedFor = timesAskedFor;
    this.isDeclaredToChange = isDeclaredToChange;
  }

  harmless(tool: string, params: unknown): Harmless {
    return harmlessBecause(realCall(tool, argumentsOf(params)), this.isDeclaredToChange);
  }

  /** How often this call was made already when it may not be made again, and otherwise 0. */
  timesUsedUp(tool: string, params: unknown): number {
    const key = sameCallKey(tool, params);
    if (!this.made.some((one) => one.key === key)) return 0;
    const call = realCall(tool, argumentsOf(params));
    const harmless = this.harmless(tool, params);
    const newStart = this.made.findLastIndex(
      (one) =>
        one.key !== key &&
        one.isNew &&
        (harmless === "comes out the same" ||
          ((harmless === "a program" || harmless === "a command") && one.writesFiles)),
    );
    const asked = this.timesAskedFor(call.toolName, call.args);
    const inAll = this.made.filter((one) => one.key === key).length;
    if (harmless === "a command" && inAll >= Math.max(MAX_RUNS_OF_A_COMMAND, asked)) return inAll;
    const times = this.made.slice(newStart + 1).filter((one) => one.key === key).length;
    return times > 0 && times >= asked ? times : 0;
  }

  /** To be told of every call that did what it was made for. */
  add(tool: string, params: unknown): void {
    const call = realCall(tool, argumentsOf(params));
    const harmless = this.harmless(tool, params);
    if (harmless === "looks" || harmless === "moves about") return;
    const key = sameCallKey(tool, params);
    this.made.push({
      key,
      isNew: !this.made.some((one) => one.key === key),
      writesFiles: FILE_TOOLS.has(call.toolName),
    });
  }
}
