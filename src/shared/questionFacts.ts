import { QUESTION_WORDS } from "./plainWords.ts";

/**
 * What a question says about itself on every screen: the desktop, the workbench, the phone
 * and the watch. The words are the checker's (`src/core/questionFacts.ts`), never the
 * model's; what the model wrote stands apart in `herWords`. An answer that is not certain
 * says so. It is shown as the worse of the two, unless what is certain about it is enough to
 * decide by: then it says that, and what it depends on.
 */

/** How an answer is drawn: `ok` calm, `care` amber, `final` for what cannot be taken back. */
export type FactTone = "plain" | "ok" | "care" | "final";

export interface UndoFact {
  answer: "yes" | "nothing" | "no" | "unknown";
  text: string;
  tone: FactTone;
  /** Until when, when the answer is a yes with an end. */
  detail: string | null;
}

export interface SentFact {
  /** `page`: only to the web page that is open. */
  answer: "yes" | "no" | "page" | "unknown";
  text: string;
  tone: FactTone;
  /** Where on the internet it certainly goes. Empty is no answer: `text` says what is known. */
  hosts: string[];
}

export interface QuestionFacts {
  version: 1;
  /** The question in one sentence. */
  title: string;
  /** What she wrote about it herself: her claim, not a fact. */
  herWords: string | null;
  touches: {
    text: string;
    /** The folders and files by name, as far as they are certain. */
    places: string[];
    /** Files counted on the disk as the question was put; null when nothing was counted. */
    count: number | null;
  };
  undo: UndoFact;
  sent: SentFact;
  exact: {
    kind: "command" | "change" | "none";
    label: string;
    /** Whole, never shortened; a character that does not show is written as `<U+202E>`. */
    text: string;
  };
  /** Only the PC may answer. */
  pcOnly: boolean;
  pcOnlyReason: string | null;
  /** It touches a place where passwords or keys are kept. Never set for a question that only asks with care. */
  privateData: boolean;
  /** What makes the text below easy to misread. */
  warnings: string[];
  /**
   * Why he is asked at all: what the app's own rules said, one line each. Never what she wrote.
   * Missing where nobody put it here: a daemon of an older version, a card that says it beside
   * the facts.
   */
  reasons?: string[];
}

type UndoWords = Omit<UndoFact, "detail"> & { detail?: string };

export const UNDO = {
  copy: {
    answer: "yes",
    text: "Yes. She keeps a copy first.",
    tone: "ok",
    detail: "The copy is kept until newer copies need its room.",
  },
  bin: { answer: "yes", text: "Yes, until you empty the bin.", tone: "ok" },
  cancel: { answer: "yes", text: "Yes. You can cancel it again.", tone: "ok" },
  nothing: { answer: "nothing", text: "Nothing is changed.", tone: "ok" },
  gone: { answer: "no", text: "No. They are gone afterwards.", tone: "final" },
  goneOne: { answer: "no", text: "No. It is gone afterwards.", tone: "final" },
  final: { answer: "no", text: "No. It can't be taken back afterwards.", tone: "final" },
  unknown: { answer: "unknown", text: "I can't tell. Treat it as a no.", tone: "care" },
} as const satisfies Record<string, UndoWords>;

export const SENT = {
  internet: { answer: "yes", text: "Yes, to the internet", tone: "plain" },
  people: { answer: "yes", text: "Yes, to other people or a service outside", tone: "plain" },
  /** To a server that runs here: what that one does with it is not known. */
  thisPc: { answer: "yes", text: "Yes, to a program on this PC", tone: "plain" },
  otherPc: { answer: "yes", text: "Yes, to your other PC", tone: "plain" },
  otherPcAndOn: {
    answer: "yes",
    text: "Yes, to your other PC, and from there to the internet",
    tone: "plain",
  },
  phone: { answer: "yes", text: "Yes, to your phone", tone: "plain" },
  brain: {
    answer: "yes",
    text: "Yes, what she finds goes to her brain, which is not on this PC",
    tone: "plain",
  },
  page: { answer: "page", text: "Only to the page that is open", tone: "plain" },
  nothing: { answer: "no", text: "No, everything stays on your PC", tone: "plain" },
  /** Her brain may be elsewhere: it wrote the text, and is told only that it was saved. */
  nothingNew: { answer: "no", text: "No, nothing new leaves your PC", tone: "plain" },
  /** The deed itself sends nothing, and the place is certainly on a disk of this PC. */
  fileNotByHer: {
    answer: "unknown",
    text: "Not by her. If this folder is synced, the file goes along.",
    tone: "plain",
  },
  changeNotByHer: {
    answer: "unknown",
    text: "Not by her. If a folder here is synced, the change goes along.",
    tone: "plain",
  },
  unknown: { answer: "unknown", text: "I can't tell. Treat it as a yes.", tone: "care" },
} as const satisfies Record<string, Omit<SentFact, "hosts">>;

/** Into the folder of a service that copies it; `service` is one of our own words for one. */
export const SENT_ALONG = {
  file: (service: string) =>
    `Yes. Her file goes into a synced folder (${service}), so it is copied to that service.`,
  change: (service: string) =>
    `Yes. This changes a synced folder (${service}), so the change is copied to that service.`,
};

export interface FactRow {
  id: "touches" | "undo" | "sent";
  label: string;
  text: string;
  tone: FactTone;
}

/** The three lines under the question, in the order every screen shows them. */
export function questionFactRows(facts: QuestionFacts): FactRow[] {
  const { touches, undo, sent } = facts;
  return [
    { id: "touches", label: QUESTION_WORDS.touches, text: touches.text, tone: "plain" },
    { id: "undo", label: QUESTION_WORDS.undo, text: undo.text, tone: undo.tone },
    { id: "sent", label: QUESTION_WORDS.sent, text: sent.text, tone: sent.tone },
  ];
}
