import type { TracedCall } from "./trace.ts";
import { cutWhole, oneLine } from "./turnBudget.ts";

/**
 * The record an edit turn is given of the answer he cut in on (phase 8B-1): his request,
 * what she had said, which calls really ran and the call that was running. It goes beside
 * his message as her own notes, never into it, and keeps out what she read from outside or
 * may not keep, as her conversation does.
 */

/** Starts the record, after a blank line, so that old history drops it as it drops her notes. */
export const INTERRUPTION_MARK = "[when you were interrupted]";
export const RECORD_REQUEST_MAX = 400;
export const RECORD_SAID_MAX = 600;
/** How much of a call's result one line of what was done keeps (`doneLine`). */
export const DONE_LINE_RESULT_MAX = 120;
export const RECORD_CUT_RESULT_MAX = 600;
export const RECORD_CALLS_MAX = 12;
/** Stands in for what she had said when it repeated what may not be kept or leave this PC. */
export const RECORD_SAID_WITHHELD =
  "(not kept: it repeated something you read that is not written down here)";

type Call = Pick<TracedCall, "tool" | "result" | "outcome">;

export interface InterruptionRecordInput {
  /** His words in the answer he cut in on. */
  request: string;
  /** What she had said in it, across all its segments. */
  said: string;
  /** Its calls in the order they ran, the cut call left out. */
  calls: readonly Call[];
  /** The call that was running when he cut in, and what it said if it came back. */
  cut: { tool: string; result: string | null } | null;
  /** It read what is never written down. */
  readUnsaved: boolean;
  /** It read what stays on this computer. */
  readLocalOnly: boolean;
  /** The conversation holds text from outside. */
  readOutside: boolean;
  /** The edit turn's route leaves this PC. */
  offMachine: boolean;
  /** Tools shown by name and status only: what they return may not be kept or leave. */
  nameOnly: ReadonlySet<string>;
  /** Puts his form of address into the fixed lines; what is quoted is never rewritten. */
  addressLine?: (line: string) => string;
}

/** The tool `remember` (`TOOLS.remember`); its reply alone may show something under withholding. */
const REMEMBER = "remember";
/** The head of her reply for a note she saved, refreshed or corrected, with that note's id. */
const SAVED_NOTE =
  /^(?:Saved(?: \(kept untrusted and local-only\))?|Already knew that; refreshed|Corrected:) \[([0-9a-f]{8})\]/;
/** Her reply when his note was kept over her correction: she saved nothing. */
const HELD_FOR_REVIEW = /^Kept what .{1,80}? told you; your reading is on the review list\./;

/**
 * A call of hers that ran, as one line of what was already done: the tool and what it said.
 * `withheld` keeps only the tool, for a result that may not be repeated where the line goes:
 * in a job's "already done" list (7b), any result once her turn read what is never written
 * down or text from outside, as the job's turn reads the line as his message and so as his to
 * vouch for; in the record, any result the record drops, and the result of a `nameOnly` tool.
 */
export function doneLine(call: Call, withheld: boolean): string {
  const summary = withheld ? "" : cutWhole(oneLine(call.result), DONE_LINE_RESULT_MAX, "…");
  const failed = call.outcome === "failed" ? " (failed)" : "";
  return `- ${call.tool}${failed}${summary ? `: ${summary}` : ""}`;
}

/**
 * A done or failed call in the record. With results dropped, a done `remember` keeps the id of
 * the note it saved, which carries no outside text: without it an edit like "no, 8081" has no
 * id to replace, and a second, conflicting note is saved.
 */
function recordLine(call: Call, dropped: boolean, nameOnly: ReadonlySet<string>): string {
  if (dropped && call.tool === REMEMBER && call.outcome === "done") {
    // Matched at the head: the reply can name a second note (a similar one, or his kept one).
    const id = SAVED_NOTE.exec(call.result)?.[1];
    if (id !== undefined) return `- ${REMEMBER}: saved [${id}]`;
    if (HELD_FOR_REVIEW.test(call.result)) return `- ${REMEMBER}: held for their review`;
    return `- ${REMEMBER}`;
  }
  return doneLine(call, dropped || nameOnly.has(call.tool));
}

/** The record, as a block of its own that starts with a blank line. */
export function buildInterruptionRecord(input: InterruptionRecordInput): string {
  const fixed = input.addressLine ?? ((line: string): string => line);
  const quoted = (text: string, max: number): string => `"${cutWhole(oneLine(text), max, "…")}"`;
  const localOnlyLeaving = input.offMachine && input.readLocalOnly;
  // As `doneLine`'s `withheld`, and as history keeps local-only results off another machine.
  const dropped = input.readUnsaved || input.readOutside || localOnlyLeaving;
  const saidWithheld = input.readUnsaved || localOnlyLeaving;

  const lines = [
    fixed(
      `${INTERRUPTION_MARK} Your own notes on the answer Captain cut in on. Only the request line is their words.`,
    ),
    `${fixed("Captain's request, as they said it:")} ${quoted(input.request, RECORD_REQUEST_MAX)}`,
    `${fixed("What you had said so far (your words, not proof that anything was done):")} ${
      saidWithheld ? RECORD_SAID_WITHHELD : quoted(input.said, RECORD_SAID_MAX)
    }`,
  ];

  const ran = input.calls.filter((call) => call.outcome === "done" || call.outcome === "failed");
  if (ran.length === 0) {
    lines.push(fixed("Done (only these really happened): nothing yet"));
  } else {
    lines.push(fixed("Done (only these really happened):"));
    for (const call of ran.slice(0, RECORD_CALLS_MAX)) {
      lines.push(recordLine(call, dropped, input.nameOnly));
    }
    if (ran.length > RECORD_CALLS_MAX) {
      lines.push(`- …and ${ran.length - RECORD_CALLS_MAX} more`);
    }
  }

  const notRun = [
    ...new Set(
      input.calls
        .filter((call) => call.outcome === "declined" || call.outcome === "refused")
        .map((call) => call.tool),
    ),
  ];
  if (notRun.length > 0) {
    lines.push(`${fixed("Not run (not approved or refused):")} ${notRun.join(", ")}`);
  }

  const { cut } = input;
  if (cut) {
    const result =
      cut.result === null || dropped || input.nameOnly.has(cut.tool)
        ? ""
        : cutWhole(oneLine(cut.result), RECORD_CUT_RESULT_MAX, "…");
    lines.push(
      `${fixed("Was running when Captain cut in, and may have partly happened:")} - ${cut.tool}${
        result ? `: ${result}` : ""
      }`,
    );
  }
  return `\n\n${lines.join("\n")}`;
}
