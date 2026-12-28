import type {
  ChatHistoryItem,
  ChatModelResponse,
  ChatSessionModelFunctions,
} from "node-llama-cpp";
import { EscalationRefusedError } from "../cascade.ts";
import { replaceInternalCaptain } from "../characterLayer.ts";
import type { ConformalModelTier } from "../conformalCalibration.ts";
import { isContextOverflow } from "../contextFit.ts";
import { DataRoutingPolicyViolationError } from "../dataRoutingPolicy.ts";
import { brainNotHere } from "../engine/shared.ts";
import { OffMachineRefusedError } from "../modelCallGate.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS } from "../permissions.ts";
import { brainNeedsGraphicsCard } from "../selfRepair/signature.ts";
import { isStreamingToolParamGuardError } from "../sharedToolLoop.ts";
import type { TracedCall } from "../trace.ts";
import type {
  PersistedConversationEnvelope,
  QueuedMessage,
  SendOptions,
  TaintSnapshot,
  TurnTaintProvenance,
  UntracedRun,
} from "./brainTypes.ts";

/** How many past messages are kept on disk for the next launch. */
export const SAVED_HISTORY_ITEMS = 60;
/** How long his turn waits for his marks to be re-checked before it takes them as held (8A). */
export const MARKS_WAIT_MS = 3_000;
export const MAX_REPLY_TOKENS = 8192;
/** Beside his words on a turn heard over her read-out, never in them. */
export const READ_OUT_HEARD_BACK =
  "Captain spoke while you were reading text aloud, so these words may be your own voice heard back. Answer in words only. If Captain wants something done, ask them to say it again.";
/** What a call answers that was to start after the reply was stopped: nothing of it ran. */
export const NOT_STARTED_AFTER_STOP = "Not done: the reply was stopped before this call started.";
/**
 * Follows the words of a call that noted items for the card (8B-3b), in what the model reads and
 * nowhere else, on a turn from a surface that draws cards (`SendOptions.showsCards`).
 */
export const DETAIL_SHOWN_NOTE =
  "(Shown on his screen word for word, with the file and line. Don't repeat it; say what it means.)";

/** Both: what either one says was read, or blocked, the other is held to as well. */
export function mergeTaint(a: TaintSnapshot, b: TaintSnapshot): TaintSnapshot {
  return {
    readOutsideText: a.readOutsideText || b.readOutsideText,
    nonPulseOutsideText: a.nonPulseOutsideText || b.nonPulseOutsideText,
    nonPulseLanHandoffBlocked: a.nonPulseLanHandoffBlocked || b.nonPulseLanHandoffBlocked,
    lanOwnerHandoffBlocked: a.lanOwnerHandoffBlocked || b.lanOwnerHandoffBlocked,
    visualTaint: a.visualTaint || b.visualTaint,
    visualTaintSource: a.visualTaintSource ?? b.visualTaintSource,
    audioTaint: a.audioTaint || b.audioTaint,
    contextPulseTaint: a.contextPulseTaint || b.contextPulseTaint,
    mcpTaint: a.mcpTaint || b.mcpTaint,
    exclusionPolicyHit: a.exclusionPolicyHit || b.exclusionPolicyHit,
    cloudEgressBlocked: a.cloudEgressBlocked || b.cloudEgressBlocked,
    untrustedLocalOnly: a.untrustedLocalOnly || b.untrustedLocalOnly,
    localOnlySources: [...new Set([...a.localOnlySources, ...b.localOnlySources])],
  };
}

/** What was read includes text from outside: a page, a screen, a sound, the pulse, a server. */
export function readFromOutside(taint: TaintSnapshot): boolean {
  return (
    taint.readOutsideText ||
    taint.nonPulseOutsideText ||
    taint.visualTaint ||
    taint.audioTaint ||
    taint.contextPulseTaint ||
    taint.mcpTaint ||
    taint.untrustedLocalOnly
  );
}

/** A turn's calls in the order they ran: the traced ones, with the untraced runs among them. */
export function callsInOrder(
  traced: readonly TracedCall[],
  runs: readonly UntracedRun[],
): Pick<TracedCall, "tool" | "result" | "outcome">[] {
  return [
    ...traced.map((call, index) => ({ call, at: index + 0.5 })),
    ...runs.map((run) => ({ call: run, at: run.after })),
  ]
    .sort((a, b) => a.at - b.at)
    .map(({ call }) => call);
}

/**
 * A server's own words for a prompt too long for its context: the managed llama-server's HTTP 400
 * body, and the OpenAI-style wording. Kept out of `isContextOverflow`, which also decides the error
 * words he is shown.
 */
export const SERVER_CONTEXT_OVERFLOW =
  /exceed_context_size_error|exceeds the available context size|context_length_exceeded|maximum context length/;

/** The engine's words when his settings changed brains while one loaded (`engine.ts`). */
export const LOADING_CANCELLED = "Loading was cancelled.";

/**
 * Whether a turn's error may be her brain failing, for self-repair. A conversation too long to
 * hold, a policy block and a refused model off this machine are not breakage. Nor is work stopped
 * under the turn by a choice of his: a download he paused (its fetch aborts) or a brain he
 * changed mid-load. Nor is a tool call cut for being too long or going in circles: her brain
 * answers, and a restart would not make it write a shorter one.
 */
export function mayBeHerBrain(error: unknown): boolean {
  return !(
    (error instanceof Error && error.name === "AbortError") ||
    (error instanceof Error && error.message === LOADING_CANCELLED) ||
    isContextOverflow(error) ||
    SERVER_CONTEXT_OVERFLOW.test(error instanceof Error ? error.message : String(error)) ||
    error instanceof DataRoutingPolicyViolationError ||
    error instanceof EscalationRefusedError ||
    error instanceof OffMachineRefusedError ||
    isStreamingToolParamGuardError(error) ||
    // Her brain is on its way, or waits for him: a repair must not fetch it.
    brainNotHere(error) !== null ||
    // No usable graphics card, and the app can't run her on the processor: nothing to repair.
    brainNeedsGraphicsCard(error) === "no-gpu"
  );
}

/** The `action` of a `repair_part` call, from its traced JSON input; null when it has none. */
export function repairActionOf(input: string): string | null {
  try {
    const parsed: unknown = JSON.parse(input);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { action } = parsed as { action?: unknown };
    return typeof action === "string" ? action : null;
  } catch {
    return null;
  }
}

/** In the task of a job "carry on" starts: what comes between his words and what was done. */
export const ALREADY_DONE = "\n\nAlready done:\n";

/** Whether the list of what was done, in the task of a job "carry on" started, names `tool`. */
export function alreadyDone(task: string, tool: string): boolean {
  const at = task.lastIndexOf(ALREADY_DONE);
  if (at < 0) return false;
  // One line per call (see `doneLine`); a blank line ends the list.
  const list = task.slice(at + ALREADY_DONE.length).split("\n\n")[0] ?? "";
  return list
    .split("\n")
    .some(
      (line) =>
        line === `- ${tool}` || line.startsWith(`- ${tool}: `) || line.startsWith(`- ${tool} (`),
    );
}

/**
 * The tools that do something lasting. A reply that says "done" is only believed when
 * one of these ran in it; looking something up does not count as having done it.
 */
export const ACTION_TOOLS: ReadonlySet<string> = new Set([
  TOOLS.runCommand,
  TOOLS.writeFile,
  TOOLS.remember,
  TOOLS.saveTask,
  TOOLS.forget,
  TOOLS.setReminder,
  TOOLS.reminders,
  TOOLS.startMission,
  TOOLS.planMission,
  TOOLS.missions,
  TOOLS.deckLog,
  TOOLS.openApp,
  TOOLS.open,
  TOOLS.research,
  TOOLS.tidyStorage,
  TOOLS.repairPart,
  TOOLS.lessonPractice,
  TOOLS.windows,
  TOOLS.sound,
  TOOLS.clipboard,
  TOOLS.lockScreen,
  TOOLS.operate,
  TOOLS.phone,
  TOOLS.borrowPhoneCamera,
  TOOLS.remote,
  TOOLS.keepWatch,
  TOOLS.watchBuild,
  TOOLS.agenda,
  TOOLS.arrangeWindows,
  TOOLS.batchOrganize,
  TOOLS.clipboardQuickAction,
  TOOLS.spawnIsolatedWorker,
]);

/** The text without the full stops at its end, so a sentence built round it does not end in two. */
export function withoutClosingPeriods(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === ".") end -= 1;
  return text.slice(0, end);
}

/** What `recall` says, when it finds nothing and a saved task exists, in place of "Nothing saved matches that." */
export const savedTasksAreNotNotes = (tasks: readonly { toolName: string; name: string }[]): string =>
  `Nothing in my notes matches that. Saved tasks are not notes: each is its own tool: ${tasks
    .map((t) => `${t.toolName} ("${t.name}")`)
    .join(", ")}.`;

/** Looking in her own memory is not something she did for the user; it stays out of her journal. */
export const NOT_JOURNALLED: ReadonlySet<string> = new Set([
  TOOLS.remember,
  TOOLS.recall,
  TOOLS.forget,
]);

/** Messages shorter than this ("hi", "thanks") skip standalone recall, or query with `saidBefore + text` (`S-5`). */
export const MIN_CHARS_FOR_NOTES = 12;
export const SHORT_TURN_CHITCHAT_RE =
  /^(?:hi|hey|hello|yo|sup|ok|okay|k|cool|nice|great|awesome|thanks?|thank\s+you|thx|ty|lol|lmao|haha+|yes|no|yep|nope|sure|bye|goodbye|gn|gm|alright|cheers)[\s!?.…,]*$/i;
/** How long a reply may be held up waiting for her notes to be found. */
export const NOTES_PATIENCE_MS = 1500;

/**
 * The words for "I", and how far each is leaned away from. A nudge, not a ban: she can
 * still write them where nothing else will do (quoting Captain, "I/O"). The pieces
 * with a space in front are the ones used in the middle of a sentence.
 */
export const FIRST_PERSON_WORDS: readonly { text: string; logit: number }[] = [
  { text: " I", logit: -4 },
  { text: "I", logit: -4 },
  { text: " My", logit: -3 },
  { text: "My", logit: -3 },
  { text: " my", logit: -2.5 },
  { text: " myself", logit: -3 },
  { text: " me", logit: -1.5 },
];
/** Rewording a search past this point has stopped helping; she answers from what she has. */
export const MAX_SEARCHES_PER_REPLY = 5;
/** How many messages from other devices may wait their turn at once. */
export const MAX_AWAY_WAITING = 3;
export const NOBODY_AT_THE_PC =
  "Not done. This needs Captain's say-so on the PC's own screen, and this message came from another device, so nobody is there to give it. Do not try another way. Tell Captain it has to be asked for at the PC.";
/** For this many replies a tool that was used, or picked out for a message, stays on offer. */
export const TURNS_A_TOOL_STAYS_ON_OFFER = 3;

/**
 * What these tools return is promised never to be written down: notifications are other
 * people's messages. She has it in mind for as long as the conversation is in memory;
 * the copy saved for the next launch says only that it was there.
 */
export const NEVER_SAVED: ReadonlySet<string> = new Set([
  TOOLS.notifications,
  TOOLS.searchConnectors,
  TOOLS.activateSkill,
]);
const NOT_KEPT = "(what this returned was read at the time and is not kept)";
const SAID_NOT_KEPT =
  "[[neutral]] (AI-chan told Captain what they said. Neither the notifications nor her words about them are kept: to say more about them she looks again.)";

/** True for a reply of hers that called a tool whose result stays on this computer. */
export function readLocalOnlyData(item: ChatHistoryItem): boolean {
  return (
    item.type === "model" &&
    item.response.some(
      (part) =>
        typeof part === "object" &&
        part.type === "functionCall" &&
        LOCAL_ONLY_RESULT_TOOLS.has(part.name),
    )
  );
}

export function withoutUnsavedResults(
  items: readonly ChatHistoryItem[],
  userAddress?: string,
): ChatHistoryItem[] {
  const saidNotKept = replaceInternalCaptain(SAID_NOT_KEPT, userAddress);
  return items.map((item) => {
    if (item.type !== "model") return item;
    const read = item.response.some(
      (part) =>
        typeof part === "object" && part.type === "functionCall" && NEVER_SAVED.has(part.name),
    );
    if (!read) return item;
    // Her own words in that reply repeat what was read, so they go the same way.
    let said = false;
    const response = item.response.flatMap((part): ChatModelResponse["response"] => {
      if (typeof part === "string") {
        if (said || part.trim() === "") return [];
        said = true;
        return [saidNotKept];
      }
      if (part.type === "functionCall" && NEVER_SAVED.has(part.name)) {
        return [{ ...part, result: NOT_KEPT }];
      }
      // Her thinking about it as well.
      return part.type === "segment" ? [] : [part];
    });
    return { ...item, response: said ? response : [...response, saidNotKept] };
  });
}

function adaptSchemaDescriptions(node: unknown, userAddress: string): unknown {
  if (Array.isArray(node)) return node.map((item) => adaptSchemaDescriptions(item, userAddress));
  if (typeof node !== "object" || node === null) return node;
  const rec = node as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === "description" && typeof v === "string") {
      const next = replaceInternalCaptain(v, userAddress);
      if (next !== v) changed = true;
      out[k] = next;
    } else if (typeof v === "object" && v !== null) {
      const next = adaptSchemaDescriptions(v, userAddress);
      if (next !== v) changed = true;
      out[k] = next;
    } else {
      out[k] = v;
    }
  }
  return changed ? out : node;
}

/**
 * Adapts built-in tool descriptions & parameter descriptions when the user customized
 * `character.userAddress` so tool schemas never keep hard-coded "Captain" wording.
 * Applied strictly to built-in tools BEFORE external MCP tools are merged.
 */
export function adaptBuiltInToolsForAddress(
  tools: ChatSessionModelFunctions,
  userAddress: string | undefined,
): ChatSessionModelFunctions {
  if (userAddress === undefined || userAddress.trim() === "Captain") return tools;
  const out: Record<string, ChatSessionModelFunctions[string]> = {};
  for (const [name, fn] of Object.entries(tools)) {
    const nextDesc =
      typeof fn.description === "string"
        ? replaceInternalCaptain(fn.description, userAddress)
        : fn.description;
    const nextParams =
      fn.params !== undefined
        ? (adaptSchemaDescriptions(fn.params, userAddress) as typeof fn.params)
        : undefined;
    out[name] = {
      ...fn,
      ...(nextDesc !== undefined ? { description: nextDesc } : {}),
      ...(nextParams !== undefined ? { params: nextParams } : {}),
    };
  }
  return out as ChatSessionModelFunctions;
}

export function splitHistoryExchanges(items: readonly ChatHistoryItem[]): {
  leading: ChatHistoryItem[];
  exchanges: ChatHistoryItem[][];
} {
  const leading: ChatHistoryItem[] = [];
  const exchanges: ChatHistoryItem[][] = [];
  let current: ChatHistoryItem[] | null = null;
  for (const item of items) {
    if (item.type === "user") {
      current = [item];
      exchanges.push(current);
    } else if (current) {
      current.push(item);
    } else {
      leading.push(item);
    }
  }
  return { leading, exchanges };
}

/** Whether this message's turn is offered no tools: an event being told, a retry that already used tools, a wrap-up, words heard over her read-out. */
export function offersNoTools(message: QueuedMessage): boolean {
  return (
    (message.event && !message.correction) ||
    (message.emptyRetry === true && message.emptyRetryHadTools === true) ||
    message.wrapUp === true ||
    message.overReadOut === true
  );
}

/**
 * What a message the brain queues to follow this one (a correction, the wrap-up, an empty
 * reply's retry, a continuation) keeps of it: its task and ticket, one-off model, consent and
 * dry-run choice, and words heard over her read-out, so the follow-up offers no tools either.
 * `ran` are the calls of the turn it follows.
 */
export function keptForFollowUp(
  message: QueuedMessage,
  ran: readonly TracedCall[],
): Pick<
  QueuedMessage,
  | "taskId"
  | "ticket"
  | "modelOverride"
  | "cloudConsent"
  | "cloudConsentTarget"
  | "allowHistoryTransfer"
  | "dryRun"
  | "overReadOut"
  | "showsCards"
  | "earlierCalls"
> {
  const earlierCalls = [...(message.earlierCalls ?? []), ...ran];
  return {
    ...(earlierCalls.length > 0 ? { earlierCalls } : {}),
    ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
    ...(message.ticket ? { ticket: message.ticket } : {}),
    ...(message.modelOverride ? { modelOverride: message.modelOverride } : {}),
    ...(message.cloudConsent !== undefined ? { cloudConsent: message.cloudConsent } : {}),
    // The consent covers the model it was given for, in the follow-up as in the reply.
    ...(message.cloudConsentTarget !== undefined
      ? { cloudConsentTarget: message.cloudConsentTarget }
      : {}),
    ...(message.allowHistoryTransfer !== undefined
      ? { allowHistoryTransfer: message.allowHistoryTransfer }
      : {}),
    ...(message.dryRun !== undefined ? { dryRun: message.dryRun } : {}),
    ...(message.overReadOut === true ? { overReadOut: true } : {}),
    // The surface he used decides, for her second go at his message as for her first.
    ...(message.showsCards === true ? { showsCards: true } : {}),
  };
}

/**
 * The words the checks that act without the model read: his raw words when the words he taught
 * changed them, else the message text. On an audio-tainted turn the text is the quarantine
 * wrapper, which those checks never match, and `heardRaw` is only for the record (R6).
 */
export function wordsForRawChecks(
  text: string,
  options: Pick<SendOptions, "heardRaw" | "audioTaint">,
): string {
  return options.audioTaint === true || options.heardRaw === undefined ? text : options.heardRaw;
}

/** True for built-in tools eligible for monotonically additive prefix pinning (strictly excludes `mcp:*`, `plugin:*`, `skill:*`, `workflow:*`). */
export function isBuiltinToolName(name: string): boolean {
  return (
    !name.startsWith("mcp:") &&
    !name.startsWith("plugin:") &&
    !name.startsWith("skill:") &&
    !name.startsWith("workflow:")
  );
}

export function isTurnTaintProvenance(value: unknown): value is TurnTaintProvenance {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec["outsideText"] === "boolean" &&
    (rec["externalOutsideText"] === undefined || typeof rec["externalOutsideText"] === "boolean") &&
    typeof rec["visualTaint"] === "boolean" &&
    (rec["visualTaintSource"] === undefined || typeof rec["visualTaintSource"] === "string") &&
    (rec["compactedSummary"] === undefined || typeof rec["compactedSummary"] === "boolean") &&
    (rec["ownChars"] === undefined || typeof rec["ownChars"] === "number") &&
    (rec["began"] === undefined || typeof rec["began"] === "string")
  );
}

export function isProvenanceEnvelope(value: unknown): value is PersistedConversationEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec["version"] === 2 &&
    typeof rec["localOnly"] === "boolean" &&
    (rec["lanOwnerHandoffBlocked"] === undefined ||
      typeof rec["lanOwnerHandoffBlocked"] === "boolean") &&
    isHistory(rec["items"]) &&
    Array.isArray(rec["turnTaints"]) &&
    rec["turnTaints"].every(isTurnTaintProvenance)
  );
}

/** The envelope version `Brain.saveHistory` writes. A saved conversation with a higher one came from a newer build. */
export const HISTORY_ENVELOPE_VERSION = 2;

export function isNewerHistoryEnvelope(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const version = (value as { version?: unknown }).version;
  return typeof version === "number" && version > HISTORY_ENVELOPE_VERSION;
}

/** A conversation saved with its local-only lock on (see `Brain.saveHistory`). */
export function isLockedHistory(
  value: unknown,
): value is { localOnly: true; items: ChatHistoryItem[] } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { localOnly?: unknown }).localOnly === true &&
    isHistory((value as { items?: unknown }).items)
  );
}

export function isHistory(value: unknown): value is ChatHistoryItem[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        ["user", "model", "system"].includes((item as { type?: unknown }).type as string),
    )
  );
}

/**
 * Maps canonical `BRAIN_MODELS` / `MOE_WORKSTATION_MODELS` identifiers (`"small"`, `"standard"`,
 * `"large"`, `"largeMoe"`, `"xl"`, `"xlMoe"`) and GGUF filenames / model IDs to their calibrated
 * `ConformalModelTier` (`"4B" | "9B" | "27B" | "30B" | "default"`).
 */
export function inferConformalModelTierFromHint(hint: string): ConformalModelTier {
  const raw = hint.trim().toLowerCase();
  if (!raw || raw === "auto") return "default";
  if (raw === "small") return "4B";
  if (raw === "standard") return "9B";
  if (raw === "large") return "27B";
  if (raw === "xl" || raw === "largemoe" || raw === "xlmoe") return "30B";
  if (/\b4b\b|qwen3\.[58]-4b/.test(raw)) return "4B";
  if (/\b9b\b|qwen3\.[58]-9b/.test(raw)) return "9B";
  if (/\b27b\b|qwen3\.[58]-27b/.test(raw)) return "27B";
  if (/\b(?:30|32|35|70|72|122)b\b|qwen3\.[58]-(?:30|32|35|122)b/.test(raw)) return "30B";
  return "default";
}
