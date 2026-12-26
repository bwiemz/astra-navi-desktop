import type { MissionState } from "../core/missionPlan/types.ts";
import type { ErrorClass, GraphicsCardNeed } from "../core/selfRepair/signature.ts";
import type { MissionInboxStatus } from "./missionInbox.ts";

/**
 * The everyday words for states, buttons and failures, the same on the desktop, the phone and
 * the watch. Labels say "she", "her" and "you"; one word per thing: task, question, brain,
 * bin. The exact text of an error stays under "Technical details".
 */

/** What a state asks for: amber only when she needs an answer, coral only for loss. */
export type StateTone = "calm" | "care" | "done" | "problem";

export interface StateWords {
  readonly name: string;
  readonly tone: StateTone;
}

/** A task as the running-tasks list shows it. */
export const TASK_STATUS_WORDS: Readonly<Record<MissionInboxStatus, StateWords>> = {
  running: { name: "Working on it", tone: "calm" },
  waiting_decision: { name: "Needs your answer", tone: "care" },
  paused: { name: "Paused", tone: "calm" },
  completed: { name: "Done", tone: "done" },
  stopped: { name: "Stopped", tone: "calm" },
  undone: { name: "Undone", tone: "calm" },
  failed: { name: "Didn't work", tone: "problem" },
};

/** A task as the workbench and her own board know it. */
export const TASK_STATE_WORDS: Readonly<Record<MissionState, StateWords>> = {
  planned: { name: "Not started yet", tone: "calm" },
  awaiting_approval: { name: "Needs your answer", tone: "care" },
  running: { name: "Working on it", tone: "calm" },
  blocked: { name: "Stopped, waiting for you", tone: "care" },
  completed: { name: "Done", tone: "done" },
  cancelled: { name: "Cancelled", tone: "calm" },
};

export const LINK_WORDS = {
  online: "Online",
  notConnected: "Not connected",
  unreachable: "Can't reach your PC",
  waitingToSend: "Waiting to send",
} as const;

export function tryingAgainIn(seconds: number): string {
  const whole = Math.max(1, Math.ceil(seconds));
  return `Trying again in ${whole} ${whole === 1 ? "second" : "seconds"}.`;
}

/** The words of buttons and headings. The two answers always stand in this order. */
export const ACTION_WORDS = {
  dontAllow: "Don't allow",
  allowOnce: "Allow once",
  allowForChat: "Allow for this chat",
  trustExactly: "Trust exactly this for 2 minutes, once",
  changeIt: "Change it",
  moreChoices: "More choices",
  whatWouldChange: "What would change",
  technicalDetails: "Technical details",
  later: "Later",
  tryAgain: "Try again",
  stopReply: "Stop",
  stopWork: "Stop what she's doing",
  stopTask: "Stop task",
  remove: "Remove",
  undo: "Undo",
} as const;

export const QUESTION_WORDS = {
  heading: "Astra needs your OK",
  waiting: "She has a question",
  runningTasks: "Running tasks",
  answerAtPc: "Answer this at your PC",
  readOnPhone: "Read it on your phone",
  touches: "What it touches",
  undo: "Can it be undone?",
  sent: "Is anything sent?",
  exactCommand: "Exactly what will run",
  exactChange: "Exactly what will change",
  scrollToRead: "Scroll to read everything",
  nothingRuns: "Nothing runs until you answer.",
  privateAtPc: "It touches a place where passwords or keys are kept.",
  chatAtPc: "She asked this in the chat on your PC.",
  onlyAtPc: "This kind of question is only answered at the PC itself.",
} as const;

/** What went wrong in one sentence, and the one thing to do about it. */
export interface FailureWords {
  readonly name: string;
  readonly sentence: string;
  /** What to do, as a sentence; the button beside it carries `button`. */
  readonly suggestion: string;
  readonly button: string;
}

const TRY_AGAIN = ACTION_WORDS.tryAgain;

/** For every result of `classifyError`. */
export const FAILURE_WORDS: Readonly<Record<ErrorClass, FailureWords>> = {
  exit: {
    name: "It stopped by itself",
    sentence: "A program she uses stopped before it was finished.",
    suggestion: "Try again. If it stops again, look at the technical details.",
    button: TRY_AGAIN,
  },
  enoent: {
    name: "Something is missing",
    sentence: "A file or a program she needs is not there.",
    suggestion: "Check that it was not moved or deleted, then try again.",
    button: TRY_AGAIN,
  },
  econnrefused: {
    name: "No answer",
    sentence: "The program she talks to is not running.",
    suggestion: "Start it, or wait a moment, then try again.",
    button: TRY_AGAIN,
  },
  timeout: {
    name: "It took too long",
    sentence: "She waited, but no answer came in time.",
    suggestion: "Try again in a moment.",
    button: TRY_AGAIN,
  },
  digest: {
    name: "A file is not what it should be",
    sentence: "A downloaded file is damaged or was changed, so she did not use it.",
    suggestion: "Download it again.",
    button: "Download again",
  },
  oom: {
    name: "Not enough memory",
    sentence: "There is not enough free memory for this right now.",
    suggestion: "Close a game or another big program, then try again.",
    button: TRY_AGAIN,
  },
  load: {
    name: "It did not start",
    sentence: "A part of her could not be loaded.",
    suggestion: "Try again. If it does not help, restart Astra Navi.",
    button: TRY_AGAIN,
  },
  programming: {
    name: "A mistake in the app",
    sentence: "Something went wrong inside Astra Navi. It is not your fault.",
    suggestion: "Try again. If it comes back, report it with the technical details.",
    button: TRY_AGAIN,
  },
  "too-slow": {
    name: "Too slow on this PC",
    sentence: "Her brain needs too long for an answer on this PC.",
    suggestion: "Choose a smaller brain in her settings.",
    button: "Choose a brain",
  },
  other: {
    name: "It didn't work",
    sentence: "Something went wrong.",
    suggestion: "Try again. The technical details say more.",
    button: TRY_AGAIN,
  },
};

/** A file that could not be written or read, where the computer says why. */
export const FILE_WORDS = {
  full: {
    name: "The disk is full",
    sentence: "There is no space left on the disk.",
    suggestion: "Delete something you no longer need, then try again.",
    button: TRY_AGAIN,
  },
  refused: {
    name: "Not allowed",
    sentence: "This PC does not let her use one of her files.",
    suggestion: "Check who may read and write her folder, then try again.",
    button: TRY_AGAIN,
  },
  busy: {
    name: "The file is in use",
    sentence: "Another program is using one of her files.",
    suggestion: "Close it, or wait a moment, then try again.",
    button: TRY_AGAIN,
  },
} as const satisfies Readonly<Record<string, FailureWords>>;

/** A download, a check for updates or an online service that could not be reached. */
export const NO_NETWORK_WORDS: FailureWords = {
  name: "No connection",
  sentence: "The internet or the other computer did not answer.",
  suggestion: "Check the connection, then try again.",
  button: TRY_AGAIN,
};

/** Something she was doing that was stopped from outside, not by a fault of its own. */
export const STOPPED_WORDS: FailureWords = {
  name: "It was stopped",
  sentence: "It was stopped before it was finished.",
  suggestion: "Try again when you want it to go on.",
  button: TRY_AGAIN,
};

/** Refusals that `classifyError` puts in a wider class, but where trying again does not help. */
export const REFUSAL_WORDS: Readonly<
  Record<GraphicsCardNeed | "offline" | "too-long", FailureWords>
> = {
  "no-gpu": {
    name: "No graphics card she can use",
    sentence: "Her brain needs a graphics card, and this PC has none that works for it.",
    suggestion: "Choose another place for her to think in her settings.",
    button: "Choose a brain",
  },
  "gpu-busy": {
    name: "The graphics card is busy",
    sentence: "Another program is using the memory of the graphics card.",
    suggestion: "Close a game or another big program, then try again.",
    button: TRY_AGAIN,
  },
  offline: {
    name: "Downloads are turned off",
    sentence: "She needs a file from the internet, but downloads are turned off for it.",
    suggestion: "Let her go online for this download, then try again.",
    button: TRY_AGAIN,
  },
  "too-long": {
    name: "Too much at once",
    sentence: "That was more than she can keep in mind at once.",
    suggestion: "Ask again with less in it, or start a new conversation.",
    button: "Start a new conversation",
  },
};

/** A website that answered, but not with the file she asked it for. */
export const NOT_SENT_WORDS: FailureWords = {
  name: "The file was not sent",
  sentence: "The website answered, but did not send the file.",
  suggestion: "Wait a while, then try again.",
  button: TRY_AGAIN,
};

/** Messages written by a machine for a programmer, and which everyday words stand for them. */
const MACHINE_WORDS: readonly (readonly [pattern: RegExp, words: FailureWords])[] = [
  [/\bENOENT\b/, FAILURE_WORDS.enoent],
  [/\b(?:ENOSPC|EDQUOT)\b|^Insufficient disk space\b/, FILE_WORDS.full],
  [/\bE(?:ACCES|PERM|ROFS)\b/, FILE_WORDS.refused],
  [/\bE(?:BUSY|TXTBSY)\b/, FILE_WORDS.busy],
  [/\bdoes not match the SHA-256\b/, FAILURE_WORDS.digest],
  [/\b(?:operation|request) was aborted\b|\bAbortError\b/, STOPPED_WORDS],
  [/\bECONNREFUSED\b/, FAILURE_WORDS.econnrefused],
  [/\b(?:ETIMEDOUT|UND_ERR_\w*TIMEOUT)\b/, FAILURE_WORDS.timeout],
  [
    /\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ENETUNREACH|EHOSTUNREACH)\b|\bfetch failed\b|^(?:terminated|other side closed)$/,
    NO_NETWORK_WORDS,
  ],
  [/\bfailed with HTTP \d{3}\b/, NOT_SENT_WORDS],
  [/\b(?:Type|Reference|Range|Syntax)Error\b|\bis not a function\b|\bof (?:undefined|null)\b/, FAILURE_WORDS.programming],
  [/\bE(?:IO|EXIST|MFILE|PIPE)\b/, FAILURE_WORDS.other],
];

/** Begins the report of a change that is stored, when a part of her could not follow it. */
export const SAVED_BUT = "Your change is saved, but it does not work yet: ";

/** The words for such a message; `null` for a sentence that was written to be read. */
export const machineTextWords = (text: string): FailureWords | null =>
  MACHINE_WORDS.find(([pattern]) => pattern.test(text))?.[1] ?? null;
