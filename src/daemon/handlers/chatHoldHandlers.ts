import type { Brain, SendOptions } from "../../core/brain.ts";
import {
  parseFastVoiceCommand,
  type FastVoiceAudioFrame,
  type FastVoiceCommandResult,
} from "../../core/fastVoiceCommands.ts";
import { isQueueTaskId } from "../../core/queueTaskId.ts";
import {
  formatRawPointerContext,
  SpatialContextBinder,
  type SpatialContext,
} from "../../core/spatialBinding.ts";
import { USER_VOCAL_TONES, type UserVocalTone } from "../../core/voice/expressiveAudio.ts";
import type { HoldListenerState, VoiceHoldRelease } from "../../shared/ipc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/*
 * Attached to her daemon (phase 8B-1), the daemon's brain owns the hold: when he talks over her,
 * the desktop's voice side asks the daemon to hold her work (`chat.hold`), tells it what the
 * listener is doing (`chat.holdListener`) and how his words came out (`chat.releaseHold`), and
 * his words themselves arrive as `chat.send`, which settles the hold here as an edit or a release.
 */

/** What `chat.send` takes: the wire's fields, checked (`parseChatSendParams`). */
export interface ChatSendInput {
  taskId?: string;
  text: string;
  modelOverride?: string;
  spoken?: boolean;
  vocalTone?: UserVocalTone;
  vocalToneConfidence?: number;
  /** Heard while her read-out audio still played, so it may be her own echo: it may only stop, quiet or read. */
  overReadOut?: boolean;
  /**
   * His words as they read without the words he taught, when those changed them
   * (`SendOptions.heardRaw`). The daemon's fast commands and the brain's own checks read this.
   */
  heardRaw?: string;
  /** Sent from a desktop that draws the detail card (`SendOptions.showsCards`). */
  showsCards?: boolean;
  away?: boolean;
  dryRun?: boolean;
  cloudConsent?: boolean;
  /**
   * The off-machine model (`offMachineConsentKey`) the user saw when consenting. Consent
   * covers that model only: a turn that would go elsewhere is refused, not sent.
   */
  cloudConsentTarget?: string;
  allowHistoryTransfer?: boolean;
  pointerContext?: SpatialContext | string;
  /** Once aborted, the turn is not begun (stopping a begun one is `Brain.cancelTask`). */
  signal?: AbortSignal;
  /**
   * Set by the held path only, never read from the wire: the fast path already had these words,
   * so the queued path does not try them again. One try per utterance: the first try's miss has
   * already dropped her open "which one?", and a second would read the memory again.
   */
  fastPathTried?: boolean;
}

export interface ChatSendResult {
  ok: true;
  taskId: string;
  reply: string;
  dryRun?: boolean;
  /** How his words settled the hold they arrived during, when they did. */
  held?: "released" | "edit";
}

export interface ChatHoldHandlerDeps {
  getBrain(): Brain | null;
  /** The daemon's own binder, which knows the windows kept out of her sight. */
  getSpatialBinder(): SpatialContextBinder | null;
  /** The queued path: a task id, a ticket and a place in the daemon's line of messages. */
  sendChat(
    input: ChatSendInput,
    onEvent?: (event: string, params: unknown) => void,
  ): Promise<ChatSendResult>;
  handleFastVoiceUtterance(
    text: string,
    options: {
      source: "voice" | "phone";
      dryRun: boolean;
      overReadOut?: boolean;
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
    },
  ): Promise<FastVoiceCommandResult>;
  /** Forgets her last fast timer action: his words are handed to the brain (not on a dry run). */
  clearFastFollowUps?: () => void;
}

export interface ChatHoldController {
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
  /** What the queued path hands `brain.send` beside his words: see `turnOptions`. */
  turnOptions(input: ChatSendInput): Pick<SendOptions, "showsCards" | "heardRaw">;
}

const HOLD_LISTENER_STATES: readonly HoldListenerState[] = ["busy", "idle", "called"];
/** `link-closed` is not here: only the daemon sees a connection close, never the wire. */
const WIRE_HOLD_RELEASES: readonly VoiceHoldRelease[] = [
  "words",
  "no-words",
  "not-for-her",
  "answered-here",
];

/**
 * The fields `chat.send` accepts from the wire, and nothing else. The brain-only fields
 * (`interruption`, `ownerWords`, `continuation`, `event`) are never read, and a `queue` or
 * `queue:` task id, which marks one of her queued jobs rather than his words, is dropped.
 */
export function parseChatSendParams(params: Record<string, unknown>): ChatSendInput {
  const rawPointer = params["pointerContext"];
  const pointerContext =
    typeof rawPointer === "string" ||
    (typeof rawPointer === "object" && rawPointer !== null && !Array.isArray(rawPointer))
      ? (rawPointer as SpatialContext | string)
      : undefined;
  const rawTone = typeof params["vocalTone"] === "string" ? params["vocalTone"] : undefined;
  const vocalTone =
    rawTone && (USER_VOCAL_TONES as readonly string[]).includes(rawTone)
      ? (rawTone as UserVocalTone)
      : undefined;
  const vocalToneConfidence =
    typeof params["vocalToneConfidence"] === "number" &&
    Number.isFinite(params["vocalToneConfidence"])
      ? Math.max(0, Math.min(1, params["vocalToneConfidence"]))
      : undefined;
  const taskId = typeof params["taskId"] === "string" ? params["taskId"].trim() : "";
  // Checks that act without the model read it, so a value of the wrong kind is never dropped.
  const rawHeard = params["heardRaw"];
  if (rawHeard !== undefined && typeof rawHeard !== "string") {
    throw new Error("chat.send heardRaw must be text.");
  }
  return {
    ...(taskId && !isQueueTaskId(taskId) ? { taskId } : {}),
    text: typeof params["text"] === "string" ? params["text"] : "",
    ...(typeof params["modelOverride"] === "string"
      ? { modelOverride: params["modelOverride"] }
      : {}),
    spoken: params["spoken"] === true,
    ...(vocalTone ? { vocalTone } : {}),
    ...(vocalToneConfidence !== undefined ? { vocalToneConfidence } : {}),
    ...(params["overReadOut"] === true ? { overReadOut: true } : {}),
    ...(rawHeard !== undefined ? { heardRaw: rawHeard } : {}),
    showsCards: params["showsCards"] === true,
    away: params["away"] === true,
    dryRun: params["dryRun"] === true,
    cloudConsent: params["cloudConsent"] === true,
    ...(typeof params["cloudConsentTarget"] === "string"
      ? { cloudConsentTarget: params["cloudConsentTarget"] }
      : {}),
    allowHistoryTransfer: params["allowHistoryTransfer"] === true,
    ...(pointerContext !== undefined ? { pointerContext } : {}),
  };
}

/**
 * His words with what he pointed at, as the model is given them. An object is formatted by the
 * daemon's own binder, so a window kept out of her sight stays out; a fresh binder is used only
 * when the daemon has none. Both `chat.send` paths add it the same way.
 */
export function withPointerText(
  text: string,
  pointerContext: SpatialContext | string | undefined,
  binder: SpatialContextBinder | null,
): string {
  if (pointerContext === undefined) return text;
  const pointer =
    typeof pointerContext === "string"
      ? formatRawPointerContext(pointerContext)
      : typeof pointerContext === "object" && pointerContext !== null
        ? (binder ?? new SpatialContextBinder()).formatForPrompt(pointerContext)
        : "";
  return pointer ? `${text}\n${pointer}` : text;
}

/**
 * What a `chat.send` hands the brain beside the words, on either path: the surface that draws
 * the detail card, and his raw words with the pointer text added as it is to the words, so
 * `heardRaw` stays the message as it would read without the correction.
 */
function turnOptions(
  input: ChatSendInput,
  binder: SpatialContextBinder | null,
): Pick<SendOptions, "showsCards" | "heardRaw"> {
  return {
    ...(input.showsCards === true ? { showsCards: true } : {}),
    ...(input.heardRaw !== undefined
      ? { heardRaw: withPointerText(input.heardRaw, input.pointerContext, binder) }
      : {}),
  };
}

/**
 * Spoken words go to the daemon's fast commands first (a timer, "stop", "where were we"). On a
 * match the reply is streamed and returned; null when no fast command takes them.
 */
export async function answerFastVoiceFirst(
  handleFast: ChatHoldHandlerDeps["handleFastVoiceUtterance"],
  input: { text: string; away: boolean; dryRun: boolean; overReadOut?: boolean },
  onEvent?: (event: string, params: unknown) => void,
): Promise<{ reply: string; dryRun: boolean } | null> {
  const fast = await handleFast(input.text, {
    source: input.away ? "phone" : "voice",
    dryRun: input.dryRun,
    ...(input.overReadOut === true ? { overReadOut: true } : {}),
    onAudioFrame: (frame) => {
      onEvent?.("voice.audio", {
        earcon: frame.earcon,
        sampleRate: frame.sampleRate,
        channels: frame.channels,
        pcm16le: frame.pcm16le.toString("base64"),
      });
    },
  });
  if (!fast.matched) return null;
  onEvent?.("text", { delta: fast.reply });
  return { reply: fast.reply, dryRun: input.dryRun || fast.dryRun === true };
}

/** What a stop said while her work was held replies, dry run or not: the work did stop. */
const HELD_STOP_REPLY = "Stopped.";

export function createChatHoldHandlers(deps: ChatHoldHandlerDeps): ChatHoldController {
  /**
   * His words arrived while her work was held for them. They settle the hold here, in the
   * daemon, as `Brain.send` does in the desktop's own brain: a work phrase releases it, anything
   * else edits the held answer. The edit turn runs on the held answer's task and route, so this
   * path sets no task, ticket or model of its own.
   */
  async function sendWhileHeld(
    brain: Brain,
    input: ChatSendInput,
    emit: (event: string, params: unknown) => void,
  ): Promise<ChatSendResult> {
    const { text } = input;
    if (!text.trim()) throw new Error("chat.send requires non-empty text.");
    const taskId = input.taskId ?? "default";
    const dryRun = input.dryRun === true || brain.isDryRunMode();
    // The fast commands and the settle read his raw words when the words he taught changed them.
    const sent = turnOptions(input, deps.getSpatialBinder());
    if (input.spoken === true) {
      const stop = parseFastVoiceCommand(input.heardRaw ?? text)?.kind === "stop";
      // A stop ends the held work at once: the fast path's dry run only previews it, and would
      // leave the work to carry on once the hold's limit ran out.
      if (stop) brain.interrupt();
      const previewedStop = stop && dryRun;
      const fast = await answerFastVoiceFirst(
        (utterance, options) => deps.handleFastVoiceUtterance(utterance, options),
        {
          text: input.heardRaw ?? text,
          away: input.away === true,
          dryRun,
          ...(input.overReadOut === true ? { overReadOut: true } : {}),
        },
        previewedStop
          ? (event, params) => {
              if (event !== "text") emit(event, params);
            }
          : emit,
      );
      if (fast) {
        // Answered here, so the held work goes on; a stop already ended it.
        if (!stop) brain.releaseHold("answered-here");
        const reply = previewedStop ? HELD_STOP_REPLY : fast.reply;
        if (previewedStop) emit("text", { delta: reply });
        // A previewed stop is not reported as a preview: the work really stopped.
        const preview = fast.dryRun && !previewedStop;
        return { ok: true, taskId, reply, ...(preview ? { dryRun: true } : {}) };
      }
      // The hold may have ended while the fast path was asked (its limit, its cap, another
      // client's release): then these words are a message of their own, and queue as one.
      if (!brain.isHeldForWords()) return deps.sendChat({ ...input, fastPathTried: true }, emit);
    }
    const words = withPointerText(text, input.pointerContext, deps.getSpatialBinder());
    // His words go to her held work, so a "make that fifteen" after them is not about her timer.
    // Not for words heard over her read-out: they may be her own echo, so the memory stays.
    if (!dryRun && input.overReadOut !== true) deps.clearFastFollowUps?.();
    // Asked in the same tick as the send, so it is the settle the send makes.
    const outcome = brain.holdSettleFor(words, sent);
    const taken = brain.send(words, {
      spoken: input.spoken === true,
      ...(input.vocalTone ? { vocalTone: input.vocalTone } : {}),
      ...(input.vocalToneConfidence !== undefined
        ? { vocalToneConfidence: input.vocalToneConfidence }
        : {}),
      ...(input.overReadOut === true ? { overReadOut: true } : {}),
      ...sent,
      away: input.away === true,
      ...(dryRun ? { dryRun: true } : {}),
      ...(input.cloudConsent === true ? { cloudConsent: true } : {}),
      ...(input.cloudConsentTarget !== undefined
        ? { cloudConsentTarget: input.cloudConsentTarget }
        : {}),
      ...(input.allowHistoryTransfer === true ? { allowHistoryTransfer: true } : {}),
    });
    // The reply streams to every client as `brain:event`.
    return { ok: true, taskId, reply: "", ...(taken && outcome ? { held: outcome } : {}) };
  }

  function buildRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      "chat.send": (params, ctx) => {
        const input = parseChatSendParams(params);
        const emit = (event: string, evParams: unknown): void => ctx.emitEvent(event, evParams);
        // Decided as the words arrive, with nothing awaited first: they are his words to a held
        // answer only if the hold is open now.
        const brain = deps.getBrain();
        if (brain?.isHeldForWords()) return sendWhileHeld(brain, input, emit);
        return deps.sendChat(input, emit);
      },
      // Closing the connection that asked for the hold settles it (`link-closed`).
      "chat.hold": (_params, ctx) => ({
        result: deps.getBrain()?.holdForWords(ctx.signal) ?? "none",
      }),
      "chat.holdListener": (params) => {
        const state = params["state"];
        if (!HOLD_LISTENER_STATES.includes(state as HoldListenerState)) {
          throw new Error(
            `chat.holdListener requires "state" to be one of ${HOLD_LISTENER_STATES.join(", ")}.`,
          );
        }
        deps.getBrain()?.holdListenerState(state as HoldListenerState);
        return { ok: true };
      },
      "chat.releaseHold": (params) => {
        const how = params["how"];
        if (!WIRE_HOLD_RELEASES.includes(how as VoiceHoldRelease)) {
          throw new Error(
            `chat.releaseHold requires "how" to be one of ${WIRE_HOLD_RELEASES.join(", ")}.`,
          );
        }
        return {
          ok: true,
          released: deps.getBrain()?.releaseHold(how as VoiceHoldRelease) ?? false,
        };
      },
    };
  }

  return {
    buildRpcHandlers,
    turnOptions: (input) => turnOptions(input, deps.getSpatialBinder()),
  };
}
