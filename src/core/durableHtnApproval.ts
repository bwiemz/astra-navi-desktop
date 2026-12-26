import type { DurableHtnApprovalPreview } from "../shared/v83DurableHtnIpc.ts";
import { scrubCredentialTokens } from "./credentialScrub.ts";
import { computeSurgicalDiffSummary, type SurgicalDiffSummary } from "./missionDiff.ts";
import { planEdits, readEditSpecs, type EditPlan, type MissionFiles, type PlannedChange } from "./missionEditPlan.ts";
import { GOAL_HELP } from "./missionGoalSteps.ts";
import { describeSpans, mergeSpans } from "./missionLineRefs.ts";

/**
 * The card that asks for approval of a mission step (`src/core/durableHtnApproval.ts`).
 *
 * A card is only made for a step that can be done and that does something. It says in plain words
 * what will happen and shows the exact change or command; where there is nothing to show, it says
 * so. The file states it is made from are kept with it, and only those are approved.
 */

type ScopedInputs = Readonly<Record<string, unknown>>;

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const words = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Why a step can't be turned into an action, or null when it can. */
export function cannotDoReason(inputs: ScopedInputs): string | null {
  if (inputs["phase"] === "needs_clearer_goal") return words(inputs["reason"]) || `I could not turn this into steps. ${GOAL_HELP}`;
  const intent = record(inputs["editIntent"]);
  if (intent?.["action"] !== "partial_edit_requires_spec") return null;
  const target = words(intent["targetPath"]);
  return (
    words(intent["reason"]) ||
    `I could not tell what to change${target ? ` in "${target}"` : ""}, so I left everything alone. Say the old and the new text, for example: Replace "old text" with "new text"${target ? ` in ${target}` : " in notes.txt"}.`
  );
}

/** Why a goal leaves nothing to do, or null. */
export function nothingToDoReason(inputs: ScopedInputs): string | null {
  return inputs["phase"] === "nothing_to_do" ? words(inputs["reason"]) || "There is nothing to do." : null;
}

/** Steps that only prepare or check another one; a mission of nothing else has done nothing. */
export function isSupportingStep(inputs: ScopedInputs): boolean {
  return inputs["supporting"] === true;
}

/** What a goal says about its steps that nothing here can check. */
export const limitsOf = (inputs: ScopedInputs): string[] => strings(inputs["limits"]);

/** The parts of a goal that became no step, in words for the person. */
export function partsNotDone(inputs: readonly ScopedInputs[]): string[] {
  const all = (key: string): string => [...new Set(inputs.flatMap((i) => strings(i[key])))].map((t) => `"${t}"`).join(", ");
  const remarks = all("remarks");
  const elsewhere = all("elsewhere");
  const forbidden = all("forbidden");
  const unanswered = all("unanswered");
  return [
    ...(unanswered ? [`I did not do this part: ${unanswered}. A mission has no place for an answer, so ask me in the chat.`] : []),
    ...(remarks ? [`I read this as a remark, not as a step: ${remarks}.`] : []),
    ...(elsewhere ? [`Not done, because a mission can't work inside another program: ${elsewhere}.`] : []),
    ...(forbidden ? [`Not done, because your goal forbids it: ${forbidden}.`] : []),
  ];
}

/** Whether something the goal asked for stays undone when all its steps are done. */
export const leavesPartsUndone = (inputs: readonly ScopedInputs[]): boolean => inputs.some((i) => ["unanswered", "elsewhere", "forbidden"].some((key) => strings(i[key]).length > 0));

export type PreparedApproval =
  | { readonly kind: "ask"; readonly preview: DurableHtnApprovalPreview }
  | { readonly kind: "not_possible"; readonly reason: string }
  | { readonly kind: "already_done"; readonly reason: string };

export interface StepForApproval {
  readonly title: string;
  readonly scopedInputs: ScopedInputs;
}

/** The plan for a step's file edits; null when it has none. */
export function planStepEdits(inputs: ScopedInputs, files: MissionFiles): EditPlan | null {
  const raw = inputs["edits"];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const specs = readEditSpecs(raw);
  return specs.ok ? planEdits(specs.edits, files) : specs;
}

export function alreadyDoneReason(unchanged: readonly string[]): string {
  return `${unchanged.map((p) => `"${p}"`).join(" and ")} already ${unchanged.length === 1 ? "is" : "are"} the way this step wants ${unchanged.length === 1 ? "it" : "them"}, so nothing was changed.`;
}

const counted = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

function describeChange(change: PlannedChange, diff: SurgicalDiffSummary): string {
  const from = change.sourcePaths.length > 0 ? ` with what I read in ${change.sourcePaths.join(" and ")}` : "";
  if (change.beforeText === null) return `Create ${change.relativePath}${from} (${counted(diff.afterLineCount, "line")}).`;
  if (change.edits.some((e) => e.op === "write" || e.op === "extract_report")) {
    return `Replace the whole text of ${change.relativePath}${from}. What it holds now (${counted(diff.beforeLineCount, "line")}) is overwritten.`;
  }
  if (change.edits.every((e) => e.op === "append")) {
    return `Add ${counted(Math.max(1, diff.afterLineCount - diff.beforeLineCount), "line")} at the end of ${change.relativePath}.`;
  }
  const lines = mergeSpans(diff.changedLineNumbers.map((n) => [n, n] as const));
  return lines.length === 0
    ? `Change ${change.relativePath}.`
    : lines.length > 6
      ? `Change ${counted(diff.changedLineNumbers.length, "line")} of ${change.relativePath}.`
      : `Change ${describeSpans(lines)} of ${change.relativePath}.`;
}

/** Text for a card: secrets hidden, and said so, because the person approves what is shown. */
class CardText {
  hidden = false;
  readonly clean = (text: string): string => {
    const out = scrubCredentialTokens(text);
    if (out !== text) this.hidden = true;
    return out;
  };
}

const MAX_CARD_DIFF_CHARS = 24_000;
const MAX_SCRIPT_CHARS = 4_000;

/**
 * Prepares the card of one step. `extraNotes` are said first, such as why it is asked again.
 */
export function prepareStepApproval(
  step: StepForApproval,
  context: {
    readonly files: MissionFiles;
    readonly root: string;
    readonly extraNotes?: readonly string[];
  },
): PreparedApproval {
  const inputs = step.scopedInputs;
  const text = new CardText();
  const notes = [...(context.extraNotes ?? [])];
  const said: string[] = [];

  let command: string | undefined;
  let args: string[] | undefined;
  let cwd: string | undefined;
  let commandLine: string | undefined;
  const missionStep = record(inputs["missionStep"]);
  const spec = [record(inputs["commandSpec"]), record(inputs["testCommand"])].find((r) => words(r?.["command"])) ?? null;
  const direct = words(inputs["command"]) || words(missionStep?.["command"]);
  const script = words(inputs["script"]);
  if (spec) {
    command = text.clean(words(spec["command"]));
    args = strings(spec["args"]).map(text.clean);
    cwd = text.clean(words(spec["cwd"]) || context.root);
    commandLine = [command, ...args].join(" ");
  } else if (direct) {
    command = text.clean(direct);
    cwd = text.clean(words(inputs["cwd"]) || context.root);
    commandLine = command;
  } else if (script) {
    command = "script";
    commandLine = text.clean(script.slice(0, MAX_SCRIPT_CHARS));
    if (script.length > MAX_SCRIPT_CHARS) notes.push(`The script is longer than shown here: ${script.length - MAX_SCRIPT_CHARS} more characters.`);
  }
  if (commandLine !== undefined) {
    said.push(
      command === "script"
        ? "Run the script shown below, inside its sandbox."
        : `Run the command shown below${cwd ? ` in ${cwd}` : ""}. I can't show in advance what it will change.`,
    );
  }

  const plan = planStepEdits(inputs, context.files);
  if (plan && !plan.ok) return { kind: "not_possible", reason: plan.error };
  const changes = plan?.changes ?? [];
  if (plan && changes.length === 0 && commandLine === undefined) {
    return { kind: "already_done", reason: alreadyDoneReason(plan.unchanged) };
  }
  if (plan && plan.unchanged.length > 0 && changes.length > 0) notes.push(alreadyDoneReason(plan.unchanged).replace(", so nothing was changed", ""));
  const diffs: string[] = [];
  const summaries: string[] = [];
  let size = 0;
  for (const change of changes) {
    const diff = computeSurgicalDiffSummary(change.beforeText, change.afterText, change.relativePath);
    said.push(describeChange(change, diff));
    notes.push(...change.notes);
    summaries.push(`${change.relativePath}: ${diff.changedLineNumbers.length} line(s) changed`);
    size += diff.unifiedDiff.length;
    if (size <= MAX_CARD_DIFF_CHARS || diffs.length === 0) diffs.push(text.clean(diff.unifiedDiff));
    else notes.push(`The change to ${change.relativePath} does not fit on this card. Reject it and ask for fewer files at once to see all of it.`);
  }

  if (said.length === 0) said.push(describeOther(step, inputs, missionStep));
  if (text.hidden) notes.push("Values that look like passwords or keys are hidden here. The step itself uses the real ones.");
  notes.push(...partsNotDone([inputs]).map((n) => n.replace(/^Not done/, "This part of your goal will not be done").replace(/^I did not do/, "I will not do")));

  const hasFiles = changes.length > 0;
  const sources = [...new Set(changes.flatMap((c) => c.sourcePaths))];
  return {
    kind: "ask",
    preview: {
      kind: commandLine !== undefined ? (hasFiles ? "mixed" : "command") : hasFiles ? "file_edit" : "other",
      targetPaths: changes.map((c) => c.relativePath),
      plainSummary: said.join(" "),
      ...(commandLine === undefined && !hasFiles ? { noPreview: true } : {}),
      ...(notes.length > 0 ? { notes: notes.map(text.clean) } : {}),
      ...(sources.length > 0 ? { sourcePaths: sources } : {}),
      ...(plan ? { changes: changes.map(({ relativePath, beforeSha256, afterSha256 }) => ({ relativePath, beforeSha256, afterSha256 })) } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(args !== undefined ? { args } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(commandLine !== undefined ? { exactCommandLine: commandLine } : {}),
      ...(diffs.length > 0 ? { unifiedDiff: diffs.join("\n\n") } : {}),
      ...(summaries.length > 0 ? { diffSummary: summaries.join("; ") } : {}),
    },
  };
}

function describeOther(step: StepForApproval, inputs: ScopedInputs, missionStep: Record<string, unknown> | null): string {
  if (missionStep) {
    const tool = words(record(missionStep["toolCall"])?.["tool"]);
    const title = words(missionStep["title"]) || step.title;
    return `Carry out "${title}"${tool ? ` with the tool ${tool}` : ""}.`;
  }
  const artifact = words(inputs["artifactPath"]);
  if (artifact) return `Save a small status file, ${artifact}, that records how far the mission is.`;
  if (inputs["phase"] === "external_submit") {
    return 'Publish or send something. Your goal names no command for this, so approving it runs nothing and sends nothing. To have it done, name the command, for example: Run npm run release.';
  }
  return `The step is "${step.title}". No file change and no command belongs to it.`;
}
