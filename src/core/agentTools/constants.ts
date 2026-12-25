import { AsyncLocalStorage } from "node:async_hooks";
import type { Memory } from "../memory.ts";
import { TOOLS } from "../permissions.ts";
import { sanitizeExtractedValue } from "../quarantinedReader.ts";
import { sanitizeVisualText, ToolSequenceGuard } from "../riskRules.ts";
import { DEFAULT_MAX_TOOL_STEPS } from "../sharedToolLoop.ts";
import { readWebPage, webSearch, type PageLink } from "../web.ts";
import type { ReplyLedger, ToolHost, WebAccess } from "./types.ts";

const callSnapshotStore = new AsyncLocalStorage<{ snapshotId?: string }>();

/** How a page's outgoing links are listed for her after its text. */
export function describeLinks(links: readonly PageLink[] | undefined): string {
  if (!links || links.length === 0) return "";
  const safe = links
    .map((link) => {
      const text = sanitizeExtractedValue(link.text).trim();
      const url = sanitizeVisualText(link.url, 300).trim();
      return text && url ? `- ${text}: ${url}` : null;
    })
    .filter((line): line is string => line !== null);
  if (safe.length === 0) return "";
  return `\nLinks on this page that lead elsewhere (its sources and further reading):\n${safe.join("\n")}`;
}

const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
/** Marks a local-only source as one connector item (`connector-item:<id>`). */
const CONNECTOR_ITEM_SOURCE = "connector-item:";
const MAX_FILE_CHARS = 20_000;
/** A reply that needs more steps than this has lost its way; make it stop and report. */
const MAX_STEPS_PER_REPLY = DEFAULT_MAX_TOOL_STEPS;
const HANDS_OFF =
  'Not done. Captain has switched on "Hands off the controls" in your tray menu, which stops you from changing anything on the PC. You can still look things up and answer questions. Tell Captain it was not done because that switch is on, and that they can switch it off there whenever they want you to act again.';
/** How a question he spoke over is traced: not a no, so the call may be asked again. */
export const SPOKE_OVER_GATE_REASON = "he spoke over the question";
/** He talked over the question: closed unanswered, which is neither a no nor a failure. */
const SPOKE_OVER_DECLINED =
  "Not done, and not approved: Captain spoke over this question, so it was closed unanswered. No one refused it and nothing failed. If it is still wanted after you hear what they say, you may ask again.";
const MOUSE_TAKEN =
  'Not done. Captain has taken the mouse and keyboard back ("leave my mouse alone"), so you do not click, type, press keys, open programs or move windows now. You can still look, watch and answer. Tell Captain it was not done for that reason, and that saying "resume hands" gives you your hands back.';
const DECLINED =
  "The user said no to this. Nothing was run or sent. It was Captain who said no: no machine or program refused, and nothing failed. Do not try another way of doing the same thing. Tell them plainly it was not done because they declined it, and ask what they would like instead.";
/**
 * Seen on a real machine with the 9B model: told no to "touch file", she said "something
 * went wrong there, let me try a different approach" and asked to do it with "cat >".
 * Another way of doing what was just refused is the same question asked again.
 */
/**
 * The tools with which one thing can be done in many ways: a command here, a command or
 * a file on another machine, a file written, a job started. A no to one of them stands
 * for all of them until the reply ends. Pressing a button or closing a window is one
 * thing done one way, and a no to one of those says nothing about the next.
 */
const MANY_WAYS: ReadonlySet<string> = new Set([
  TOOLS.runCommand,
  TOOLS.writeFile,
  TOOLS.startMission,
  TOOLS.remote,
]);
const DECLINED_ANOTHER_WAY =
  "Not done, and not asked: Captain already declined a step like this in this reply, and another way of doing the same thing is still a no. Nothing went wrong or glitched; it was Captain's decision. Stop calling tools now, tell them plainly it was not done because they declined it, and ask what they would like instead.";
const DECLINED_ALREADY =
  "Not done, and not asked again: Captain already said no to exactly this in this reply. Stop trying. Tell them it was not done and ask what they would like instead.";
const TOO_MANY_NOES =
  "Not done, and not asked: Captain has already said no several times in this reply. Stop using tools now, tell them what was not done, and ask what they would like instead.";
/** After this many refusals from the user in one reply she may not put another question. */
const MAX_DECLINES_PER_REPLY = 3;
const ENOUGH_SEARCHING =
  "Not searched: you have searched enough times in this reply and more of the same will not help. Answer from what you already found. If you found nothing you can use, say so plainly and say what you tried.";

/**
 * A small model that has just been given an answer sometimes asks for it again, word
 * for word, until its steps run out: fourteen identical weather look-ups in one reply
 * were seen. Only for calls that change nothing ("skip the next three songs" is the
 * same call three times, rightly), and only once the same call has twice running given
 * the same answer: asking "is it done yet?" until the answer changes is allowed.
 */
const SAME_CALL_AGAIN =
  "Not run again: you have just made this exact call twice in a row and got the same answer both times. It is above. Stop using tools now and tell Captain what it said.";
/** A `LOCAL_ONLY_RESULT_TOOLS` tool asked for on an off-machine route. */
const STAYS_ON_THIS_COMPUTER =
  "Not looked up: this stays on this computer and is not given to an off-machine model (saved memories, past conversations, connectors, skills, notifications, the calendar, PC audio). On the local model Captain can ask about it.";

/** What has happened so far in the reply a tool host belongs to. A host lives for one reply. */

const ledgers = new WeakMap<ToolHost, ReplyLedger>();

function ledgerOf(host: ToolHost): ReplyLedger {
  let ledger = ledgers.get(host);
  if (!ledger) {
    ledger = {
      declined: new Set(),
      declinedRepeats: new Set(),
      declinedAWay: false,
      searches: 0,
      lastCall: "",
      lastAnswer: "",
      timesRunning: 0,
    };
    ledgers.set(host, ledger);
  }
  return ledger;
}

/**
 * The sequence guard for a host whose rules carry none (see `PolicyContext.sequenceGuard`).
 * Her conversation and the daemon's runs bring their own, shared with the MCP hub; this is
 * so that no host's calls go unwatched for want of one.
 */
const ownSequenceGuards = new WeakMap<ToolHost, ToolSequenceGuard>();

function ownSequenceGuardOf(host: ToolHost): ToolSequenceGuard {
  let guard = ownSequenceGuards.get(host);
  if (!guard) {
    guard = new ToolSequenceGuard();
    ownSequenceGuards.set(host, guard);
  }
  return guard;
}

/** How a tool's own report reads when the thing it tried did not work. */
const FAILED_RESULT =
  /^(?:That failed(?::| at step \d+ of \d+)|Stopped before it finished\b|Not saved\b|Not run\b|Exit code \S+ \(failed\)|It was stopped after running too long|No open window matches|That window is gone|Nothing was (?:set|added|removed|listed|closed|changed|copied|pressed|clicked|typed|filled in|sent|scrolled|heard)|That time could not be understood|No player is open|No running mission|Nothing running has the id|No memory has the id|No installed application matches|There is nothing unused|No phone is (?:paired|in reach)|No machine is called|No other machines have been added|No control matches|Several controls match|This program does not describe)/;

/** Whether a tool's reply reads as the thing it tried not having worked. */
export function looksLikeFailedResult(text: string): boolean {
  return FAILED_RESULT.test(text);
}


const PLAIN_WEB: WebAccess = { search: webSearch, read: readWebPage };

/** What the tools need from the rest of the app. */

/**
 * Snapshot failures that mean no undo copy of the user's file can be kept safely at all: the
 * store that seals copies is missing, or the key of the existing sealed copies is. A change
 * made anyway could not be undone, and the user was never asked to accept that, so the tool
 * does not make it and says why. Any other snapshot failure is a warning, as before.
 */
const NO_SAFE_UNDO_COPY = new Set(["ESNAPSHOTUNSEALED", "ESNAPSHOTKEYMISSING"]);

/** The refusal to return instead of making the change, or null when the change may go on. */
function refusalWithoutUndoCopy(error: unknown, what: string): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !NO_SAFE_UNDO_COPY.has(code)) return null;
  const reason = error instanceof Error ? error.message : String(error);
  // Begins as every check that decides a failure reads one (`FAILED_RESULT` here, the
  // workflow runner's and the skill runner's), so the action log, the follow-through check
  // and the next workflow step all see that nothing was done.
  return `That failed: this ${what} was not made, because no undo copy could be kept. ${reason}`;
}

/**
 * For a change whose files cannot be named ahead of time: the refusal when undo copies
 * cannot be kept at all right now, or null. Any other trouble stays the warning it was.
 */
async function refusalIfNoUndoCopies(host: ToolHost, what: string): Promise<string | null> {
  if (!host.snapshotsAvailable) return null;
  try {
    await host.snapshotsAvailable();
    return null;
  } catch (error) {
    return refusalWithoutUndoCopy(error, what);
  }
}

const PLACEHOLDER_REPLACES = new Set(["null", "none", "undefined", "nil", "n/a", "-"]);

/**
 * The note id `remember` was told to replace, or undefined. Small models fill an optional
 * field with a placeholder ("null", "none", blank); that means no note, not an unknown id.
 */

const SINGLE_FACT_KINDS: ReadonlySet<Memory["kind"]> = new Set([
  "profile",
  "preference",
  "fact",
  "project",
]);

/** A trusted, active note that says nearly what this one does (same kind first, then compatible single-fact kinds). */

export const OWN_CODE_MESSAGE_CHARS = 300;

export {
  callSnapshotStore,
  COMMAND_TIMEOUT_MS,
  CONNECTOR_ITEM_SOURCE,
  MAX_FILE_CHARS,
  MAX_STEPS_PER_REPLY,
  HANDS_OFF,
  SPOKE_OVER_DECLINED,
  MOUSE_TAKEN,
  DECLINED,
  MANY_WAYS,
  DECLINED_ANOTHER_WAY,
  DECLINED_ALREADY,
  TOO_MANY_NOES,
  MAX_DECLINES_PER_REPLY,
  ENOUGH_SEARCHING,
  SAME_CALL_AGAIN,
  STAYS_ON_THIS_COMPUTER,
  ledgerOf,
  ownSequenceGuardOf,
  FAILED_RESULT,
  PLAIN_WEB,
  NO_SAFE_UNDO_COPY,
  refusalWithoutUndoCopy,
  refusalIfNoUndoCopies,
  PLACEHOLDER_REPLACES,
  SINGLE_FACT_KINDS,
};
