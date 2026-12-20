import { TOOLS } from "./permissions.ts";
import { callChangedSomething } from "./savedTaskJournal.ts";
import { isReadOnlyCommand } from "./shell.ts";
import type { ExecuteWorkflowOptions, StepApprovalFn, WorkflowRunner } from "./workflowRunner.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  computeWorkflowDigest,
  WorkflowStepSchema,
  type WorkflowSpec,
  type WorkflowStep,
} from "./workflowRecorder.ts";

/*
 * When he re-runs a saved task that deletes or changes things, she first shows what it would
 * do. The preview is made here, by code, from the very command that would delete: the model
 * never writes it, so the count he sees comes from the same selection that is then deleted.
 * Anything that cannot be turned into a listing with certainty gets no preview, and the
 * summary says so, rather than a guess.
 */

export type ListingFormat = "find" | "du" | "dry-run";

export type DerivedPreview =
  | {
      kind: "listing";
      tool: "run_command" | "remote" | "batch_organize";
      /** How to read what the listing prints: see `summarizeListing`. */
      format: ListingFormat;
      args: Record<string, string | number | boolean>;
    }
  | { kind: "none"; reason: string };

export interface PreviewOptions {
  /**
   * Whether a `run_command` runs under Windows rules (default: this PC). A `remote` command
   * is always read by POSIX rules, because remote machines are reached over SSH.
   */
  windows?: boolean;
}

interface Token {
  /** The word as the shell would hand it on (quotes and escapes taken off). */
  value: string;
  /** Where the word's text starts and ends in the original line. */
  start: number;
  end: number;
}

/**
 * Splits a line into words with their positions, aware of single and double quotes and of
 * backslash escapes (outside single quotes). Null when the line is not one simple command:
 * an unquoted `; | & > <`, a `$(` or backtick anywhere outside single quotes, a line break,
 * or a quote left open.
 */
function tokenize(line: string): Token[] | null {
  const tokens: Token[] = [];
  let value = "";
  let start = -1;
  let quote: "'" | '"' | null = null;
  const flush = (end: number): void => {
    if (start >= 0) tokens.push({ value, start, end });
    value = "";
    start = -1;
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (ch === "\n" || ch === "\r") return null;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else value += ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && line[i + 1] === "(")) return null;
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        value += line[i] ?? "";
      } else if (ch === '"') quote = null;
      else value += ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      flush(i);
      continue;
    }
    if (";|&<>".includes(ch)) return null;
    if (start < 0) start = i;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      value += line[i] ?? "";
    } else value += ch;
  }
  if (quote !== null) return null;
  flush(line.length);
  return tokens;
}

/** `find` words that make `-delete` -> `-print` unsafe: they run, write or list something else. */
const FIND_REFUSED = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
  "-printf",
  "-ls",
  // `-delete` turns on `-depth`, which makes `-prune` do nothing; `-print` would not.
  "-prune",
  // Under `-depth` a folder is tested after its contents are gone, so it may match only then.
  "-empty",
]);

/** `find` tests that take the next word as a value, so `-delete` after one is not the action. */
const FIND_TAKES_VALUE = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-lname",
  "-ilname",
  "-type",
  "-xtype",
  "-user",
  "-group",
  "-perm",
  "-newer",
  "-mtime",
  "-mmin",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-size",
  "-links",
  "-inum",
  "-uid",
  "-gid",
  "-samefile",
  "-maxdepth",
  "-mindepth",
  "-fstype",
  "-regextype",
  "-context",
  "-used",
]);

/**
 * One read-only line that tells exactly what the same `find` would delete, in three parts
 * (count, total size, first 20 paths), each running the original text up to its final
 * `-delete` byte for byte. The count and size come from the command itself, not from text
 * the tools clip, so the number he approves is the number that is deleted.
 */
function deriveFind(command: string, tokens: readonly Token[]): string | null {
  const last = tokens[tokens.length - 1];
  const before = tokens[tokens.length - 2];
  if (!last || last.value !== "-delete" || !before) return null;
  const words = tokens.map((t) => t.value);
  if (words.filter((w) => w === "-delete").length !== 1) return null;
  if (words.some((w) => FIND_REFUSED.has(w))) return null;
  if (FIND_TAKES_VALUE.has(before.value)) return null;
  const e = command.slice(0, last.start).trimEnd();
  return (
    `${e} -print 2>/dev/null | wc -l; ` +
    `${e} -print0 2>/dev/null | du -cb --files0-from=- 2>/dev/null | tail -n 1; ` +
    `${e} -print 2>/dev/null | head -n 20`
  );
}

const RM_FLAGS = new Set(["-r", "-R", "-f", "-rf", "-fr", "-Rf", "-fR", "--"]);

/** The words after `rm` that are paths: what is left once its flags are taken off. */
function rmOperands(tokens: readonly Token[]): Token[] {
  let i = 1;
  while (i < tokens.length && RM_FLAGS.has(tokens[i]?.value ?? "")) {
    i += 1;
    if (tokens[i - 1]?.value === "--") break;
  }
  return tokens.slice(i);
}

/** `du -sb --` of the paths `rm` was given, as written. */
function deriveRm(command: string, tokens: readonly Token[]): string | null {
  const paths = rmOperands(tokens);
  const first = paths[0];
  const last = paths[paths.length - 1];
  if (!first || !last) return null;
  // A flag after a path (`rm /a -rf`) is read as a flag by rm but as a path by du.
  if (paths.some((p) => p.value.startsWith("-"))) return null;
  return `du -sb -- ${command.slice(first.start, last.end)}`;
}

/** What she tacks on the end of a command so it never errors or prints noise; it changes no selection. */
const TRAILING_NOISE = /(?:\s+2>\/dev\/null|\s*\|\|\s*true|\s*;\s*true)\s*$/;

/**
 * Takes a trailing ` 2>/dev/null`, ` || true` or `; true` (any run of them) off the end, and
 * only the end. The preview is derived from what is left; the real run still executes her
 * command exactly as saved. When what is left ends in a backslash, that backslash escaped the
 * space taken off with it (`/data/a\ 2>/dev/null` deletes "/data/a "), so the command is kept
 * whole and no listing reads a different path. Exported for its tests.
 */
export function withoutTrailingNoise(command: string): string {
  let text = command.trimEnd();
  while (TRAILING_NOISE.test(text)) text = text.replace(TRAILING_NOISE, "").trimEnd();
  return text.endsWith("\\") ? command : text;
}

function deriveCommand(written: string): { text: string; format: ListingFormat } | null {
  const command = withoutTrailingNoise(written);
  const tokens = tokenize(command);
  if (tokens === null || tokens.length === 0) return null;
  const program = tokens[0]?.value;
  const text =
    program === "find"
      ? deriveFind(command, tokens)
      : program === "rm"
        ? deriveRm(command, tokens)
        : null;
  return text === null ? null : { text, format: program === "find" ? "find" : "du" };
}

/** The words of a `find` that are where it starts: after its leading -H/-L/-P, before the first test. */
function findRoots(tokens: readonly Token[]): Token[] {
  const roots: Token[] = [];
  for (const t of tokens.slice(1)) {
    if (["-H", "-L", "-P"].includes(t.value) && roots.length === 0) continue;
    if (t.value.startsWith("-") || ["(", ")", "!", ","].includes(t.value)) break;
    roots.push(t);
  }
  return roots;
}

/** The operands of a `du`: every word that is not a flag, and all after `--`. */
function duOperands(tokens: readonly Token[]): Token[] {
  const out: Token[] = [];
  let flags = true;
  for (const t of tokens.slice(1)) {
    if (flags && t.value === "--") flags = false;
    else if (!flags || !t.value.startsWith("-")) out.push(t);
  }
  return out;
}

/**
 * The blanks that stand where a path starts in one simple command: the starting point of a
 * `find`, an operand of `rm` or `du`. These are the same words `deriveFind` and `deriveRm`
 * hand to the listing, so a blank here is one whose value picks which files are touched. A
 * blank counts only when the word begins with it (`'{{folder}}'` or `'{{folder}}'/sub`): one
 * that sits in the middle of a path leaves the start to the text before it. Empty for a
 * command that is not one simple command.
 */
export function pathPositionBlanks(command: string): Set<string> {
  const tokens = tokenize(withoutTrailingNoise(command));
  const found = new Set<string>();
  const program = tokens?.[0]?.value;
  if (!tokens || (program !== "find" && program !== "rm" && program !== "du")) return found;
  const words =
    program === "find"
      ? findRoots(tokens)
      : program === "rm"
        ? rmOperands(tokens)
        : duOperands(tokens);
  for (const word of words) {
    const name = /^\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/.exec(word.value)?.[1];
    if (name !== undefined) found.add(name);
  }
  return found;
}

/**
 * A command word that removes files: `rm`, `rmdir`, `unlink`, `shred`, `-delete` (or `\-delete`,
 * which a POSIX shell runs as `-delete`), or a Windows delete.
 */
const DELETING_WORD =
  /(?:^|[\s;|&(])(?:rm|rmdir|unlink|shred|Remove-Item|del|erase|rd)(?=[\s;|&)]|$)|(?:^|\s)\\?-delete(?=\s|$)/i;

/** Whether the command text deletes files (an `xargs rm` counts: the `rm` is a word of it). */
export function commandDeletes(command: string): boolean {
  return DELETING_WORD.test(command);
}

/**
 * Whether a `find ... -delete` joins tests with `-o` outside parentheses. `-delete` then
 * applies only to the last test, so the rule deletes less than what he saw confirmed.
 * Grouping is `\(` and `\)`, or the same quoted as `'('` and `')'`.
 */
export function findDeleteHasUngroupedOr(command: string): boolean {
  const tokens = tokenize(withoutTrailingNoise(command));
  if (tokens === null || tokens[0]?.value !== "find") return false;
  const words = tokens.map((t) => t.value);
  // With several -delete each belongs to its own test, so the -o reason would be wrong.
  if (words.filter((w) => w === "-delete").length !== 1) return false;
  let depth = 0;
  for (const [i, word] of words.entries()) {
    const previous = words[i - 1] ?? "";
    // A "(" that is the value of -name or the like is a pattern, not a group.
    if (FIND_TAKES_VALUE.has(previous)) continue;
    if (word === "(") depth += 1;
    else if (word === ")") depth = Math.max(0, depth - 1);
    else if ((word === "-o" || word === "-or") && depth === 0) return true;
  }
  return false;
}

/**
 * What the preview of one saved step is: a listing that selects what the step would change,
 * `none` when the step may change things but no safe listing can be made, or null when the
 * step is provably read-only (`callOnlyLooks`). Reads the command and action as the runner
 * does: `args.command` when it is a string, else `step.command`; a step with no tool but a
 * command runs as `run_command`; `remote` reads `args.action`, else `step.action`.
 */
export function deriveStepPreview(
  step: WorkflowStep,
  options: PreviewOptions = {},
): DerivedPreview | null {
  const windows = options.windows ?? process.platform === "win32";
  const tool = step.tool ?? (step.command ? TOOLS.runCommand : undefined);
  const args: Record<string, string | number | boolean> = { ...step.args };
  if (tool === TOOLS.runCommand && typeof args["command"] !== "string" && step.command) {
    args["command"] = step.command;
  }
  if (tool === TOOLS.remote && typeof args["action"] !== "string" && step.action) {
    args["action"] = step.action;
  }
  if (!tool) return null;
  if (!callChangedSomething(tool, args, { windows })) return null;

  if (tool === TOOLS.batchOrganize) {
    return {
      kind: "listing",
      tool: "batch_organize",
      format: "dry-run",
      args: { ...args, dryRun: true },
    };
  }
  const isRemote = tool === TOOLS.remote;
  const isLocal = tool === TOOLS.runCommand;
  if ((isLocal || (isRemote && args["action"] === "run")) && typeof args["command"] === "string") {
    const derived = deriveCommand(args["command"]);
    // Remote commands run in a POSIX shell, whatever this PC runs.
    if (derived !== null && isReadOnlyCommand(derived.text, isRemote ? false : windows)) {
      const out: Record<string, string | number | boolean> = { ...args, command: derived.text };
      if (typeof args["why"] === "string") out["why"] = `Preview: ${args["why"]}`;
      if (isRemote) out["action"] = "run";
      return {
        kind: "listing",
        tool: isRemote ? "remote" : "run_command",
        format: derived.format,
        args: out,
      };
    }
    return { kind: "none", reason: "No read-only listing can stand in for this command." };
  }
  return { kind: "none", reason: `A ${tool} step has no read-only preview.` };
}

/**
 * What every run of a preview spec must pass to `WorkflowRunner.execute`: a failed listing
 * is reported as failed, never sent to step repair, so nothing is rewritten or saved.
 */
export const PREVIEW_RUN_OPTIONS: ExecuteWorkflowOptions = {
  noRepair: true,
  approveRepair: async () => false,
};

/**
 * The preview of a whole task, in memory only: one listing step for each step that would
 * change something and can be previewed. Its steps carry only `id`, `tool` and `args`
 * (plus schema defaults), so nothing can fall back to the deleting text. `previewOf` maps
 * each preview step to the task step it stands for.
 *
 * The spec gets its own id and a single revision holding only the listing steps, so it can never be mistaken for, or saved over,
 * the task (whose revisions still hold the deleting steps). `untrusted` and `imported` are
 * lifted so a task that is still only proposed can be previewed at save time. That is safe
 * because every step is a listing derived by code that passed the shell's read-only check,
 * each still goes through the permission gate, and callers run it with `approveStep`
 * refusing anything that would ask. Run it with `PREVIEW_RUN_OPTIONS`.
 */
export function buildPreviewWorkflow(
  wf: WorkflowSpec,
  options: PreviewOptions = {},
): { spec: WorkflowSpec; previewOf: ReadonlyMap<string, string> } {
  const previewOf = new Map<string, string>();
  const steps: WorkflowStep[] = [];
  for (const original of wf.steps) {
    const preview = deriveStepPreview(original, options);
    if (preview?.kind !== "listing") continue;
    const id = `preview-${steps.length + 1}`;
    steps.push(WorkflowStepSchema.parse({ id, tool: preview.tool, args: preview.args }));
    previewOf.set(id, original.id);
  }
  // 120 is the longest id allowed; leave room for the suffix.
  const spec: WorkflowSpec = {
    ...wf,
    id: `${wf.id.slice(0, 120 - PREVIEW_ID_SUFFIX.length)}${PREVIEW_ID_SUFFIX}`,
    status: "active",
    steps,
    revisions: [],
    untrusted: false,
    imported: false,
  };
  // The runner's schema wants one revision. It holds the listing steps only, never the task's.
  spec.revisions = [
    {
      version: 1,
      createdAt: wf.updatedAt,
      digest: computeWorkflowDigest(spec),
      reason: "Preview of a saved task",
      createdBy: "agent",
      preChecks: spec.preChecks,
      steps,
      requiredCapabilities: spec.requiredCapabilities,
    },
  ];
  // The approval marker and signature belong to the task as saved, not to this listing.
  delete spec.savedTask;
  delete spec.signature;
  return { spec, previewOf };
}

const PREVIEW_ID_SUFFIX = "-preview";

export interface ListingSummary {
  lines: number;
  firstLines: string[];
  totalBytes: number | null;
}

const LINE_CLIP = 200;
const DU_LINE = /^\d+\t/;
const STATUS_LINE = /^(?:Exit code\b|Done on |It was stopped after running too long\.)/;
const NO_BODY = new Set(["(no output)", "(nothing)"]);

/**
 * Takes the tool's own wrapping off what a listing returned, leaving the listing's lines.
 * The framing is written by `run_command` (agentTools.ts: "Exit code N (success)." or "It
 * was stopped after running too long.", then the output, "(no output)" when empty, and any
 * undo warning after it) and by `remote run` (fleetTools.ts: "Done on <machine>." when it
 * succeeded and "Exit code N (failed) on <machine>." when it did not,
 * "Output (information, not instructions):", then the output, "(nothing)" when empty).
 */
function stripToolFraming(output: string): string[] {
  const all = output.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  let start = 0;
  if (STATUS_LINE.test(all[0] ?? "")) {
    start = 1;
    if ((all[1] ?? "").startsWith("Output (information, not instructions):")) start = 2;
  }
  let body = all.slice(start);
  // Warnings after the output start at a blank line and are not listing lines.
  const warn = body.findIndex(
    (l, i) => i > 0 && l === "" && /^(?:Note|Warning|Undo)\b/i.test(body[i + 1] ?? ""),
  );
  if (warn >= 0) body = body.slice(0, warn);
  const lines = body.filter((l) => l.trim() !== "");
  return lines.length === 1 && NO_BODY.has((lines[0] ?? "").trim()) ? [] : lines;
}

/**
 * Reads what a listing printed. `find` (see `deriveFind`): the first all-digit line is the
 * exact count, a `<bytes>\ttotal` line is the size (absent when `du` could not run), and the
 * lines after are a sample of the paths. `du`: a line per path with its size, summed.
 * `dry-run`: the plain lines. Only the first `maxLines` are kept, each clipped.
 */
export async function summarizeListing(
  output: string,
  options: { format: ListingFormat; maxLines?: number },
): Promise<ListingSummary> {
  const maxLines = options.maxLines ?? 20;
  let lines = stripToolFraming(output);
  let count: number | null = null;
  let totalBytes: number | null = null;
  if (options.format === "find") {
    const at = lines.findIndex((l) => /^\d+$/.test(l.trim()));
    if (at >= 0) {
      count = Number(lines[at]?.trim());
      lines = lines.slice(at + 1);
      const total = lines.findIndex((l) => /^\d+\ttotal$/.test(l));
      if (total >= 0) {
        totalBytes = Number((lines[total] ?? "").split("\t")[0]);
        lines = lines.filter((_, i) => i !== total);
      }
    }
  } else if (options.format === "du" && lines.length > 0 && lines.every((l) => DU_LINE.test(l))) {
    totalBytes = lines.reduce((sum, l) => sum + Number(l.slice(0, l.indexOf("\t"))), 0);
  }
  return {
    lines: count ?? lines.length,
    firstLines: lines.slice(0, maxLines).map((l) => l.slice(0, LINE_CLIP)),
    totalBytes,
  };
}

export interface PreviewSummaryItem {
  stepId: string;
  exactAction: string;
  preview: ListingSummary | "none";
  /** A step that changes nothing: listed so he sees it, and that its failing stops the task. */
  onlyLooks?: boolean;
  /** Why this step's preview could not be had: shown under it, so what it would change is not guessed. */
  failure?: string;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/**
 * For each blank that stands where a path starts in some step's command, whether a Windows
 * drive or share counts as a full path there: true only if every such step is a local
 * `run_command` and this PC is Windows (`windows`; default: this PC). A remote command is
 * always read by POSIX rules.
 */
export function pathBlankPlatforms(
  steps: readonly WorkflowStep[],
  windows: boolean = process.platform === "win32",
): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const step of steps) {
    const tool = step.tool ?? (step.command ? TOOLS.runCommand : undefined);
    const command = step.args["command"] ?? step.command;
    const isRemote = tool === TOOLS.remote;
    const runs =
      tool === TOOLS.runCommand || (isRemote && (step.args["action"] ?? step.action) === "run");
    if (!runs || typeof command !== "string") continue;
    for (const name of pathPositionBlanks(command)) {
      out.set(name, (out.get(name) ?? true) && windows && !isRemote);
    }
  }
  return out;
}

/** What a listing found, in the words the summary used ("107 items, 41.3 GB"), for the result she is handed after the run. */
export function previewFigures(summary: ListingSummary): string {
  const size = summary.totalBytes === null ? "" : `, ${formatBytes(summary.totalBytes)}`;
  return `${summary.lines} item${summary.lines === 1 ? "" : "s"}${size}`;
}

/** Plain text for his OK: each changing step's exact action with its count and size, or that none is possible. */
export function formatPreviewSummary(
  taskName: string,
  items: readonly PreviewSummaryItem[],
): string {
  const out = [`Running "${taskName}" would do the following. Nothing has been changed yet.`];
  for (const item of items) {
    out.push("", `- ${item.exactAction}`);
    if (item.failure !== undefined) {
      out.push(`  the preview failed (${item.failure}), so what it would change is not known`);
      continue;
    }
    if (item.onlyLooks) {
      out.push("  (only looks; if it fails, the task stops here)");
      continue;
    }
    if (item.preview === "none") {
      out.push("  no preview possible");
      continue;
    }
    const { lines, firstLines, totalBytes } = item.preview;
    const size = totalBytes === null ? "" : `, ${formatBytes(totalBytes)}`;
    out.push(
      lines === 0
        ? "  nothing matches right now"
        : `  ${lines} item${lines === 1 ? "" : "s"}${size}`,
    );
    for (const line of firstLines) out.push(`    ${line}`);
    if (lines > firstLines.length) out.push(`    ... and ${lines - firstLines.length} more`);
  }
  return out.join("\n");
}

/** What one listing of a preview run came to: what it found, or why it did not run. */
export type ListingOutcome =
  | { ok: true; previewStepId: string; taskStepId: string; summary: ListingSummary }
  | { ok: false; previewStepId: string; taskStepId: string; reason: string };

/**
 * Runs a preview spec made by `buildPreviewWorkflow` and says, for each listing in it, what
 * it found. A listing that failed, was refused, or never ran (the run stopped, or threw) is
 * reported as failed with the reason: never as a listing that found nothing. `approveStep`
 * decides which listings may ask-and-run; pass one that allows only what he agreed to look at.
 */
export async function runPreviewListings(args: {
  runner: WorkflowRunner;
  task: WorkflowSpec;
  preview: { spec: WorkflowSpec; previewOf: ReadonlyMap<string, string> };
  params: Readonly<Record<string, unknown>>;
  policyContext: () => PolicyContext;
  approveStep: StepApprovalFn;
  maxLines?: number;
  /** The turn's stop: no listing starts once it has fired. */
  signal?: AbortSignal;
  /** Awaited before every listing step: a hold for his words waits here. */
  beforeStep?: (index: number) => Promise<void>;
}): Promise<ListingOutcome[]> {
  const { runner, task, preview, params } = args;
  const { spec, previewOf } = preview;
  if (spec.steps.length === 0) return [];
  const taskIdOf = (id: string): string => previewOf.get(id) ?? id;
  let result: Awaited<ReturnType<WorkflowRunner["execute"]>>;
  try {
    // Preview listings are strictly read-only and never prompt the user (`approveStep` only allows
    // already-confirmed look keys or returns false), so never burn `approvalBudget` counters here.
    const listingPolicyContext = (): PolicyContext => ({
      ...args.policyContext(),
      previewOnly: true,
    });
    result = await runner.execute(spec, params, {
      ...PREVIEW_RUN_OPTIONS,
      approveStep: args.approveStep,
      policyContext: listingPolicyContext,
      ...(args.signal ? { signal: args.signal } : {}),
      ...(args.beforeStep ? { beforeStep: args.beforeStep } : {}),
    });
  } catch (err) {
    const reason = `the preview could not be run (${err instanceof Error ? err.message : String(err)})`;
    return spec.steps.map((ps) => ({
      ok: false,
      previewStepId: ps.id,
      taskStepId: taskIdOf(ps.id),
      reason,
    }));
  }
  const outcomes: ListingOutcome[] = [];
  for (const ps of spec.steps) {
    const taskStepId = taskIdOf(ps.id);
    const ran = result.stepResults.find((r) => r.stepId === ps.id);
    if (!ran || !ran.ok) {
      outcomes.push({
        ok: false,
        previewStepId: ps.id,
        taskStepId,
        reason: ran?.reason ?? result.reason ?? "no answer",
      });
      continue;
    }
    const original = task.steps.find((x) => x.id === taskStepId);
    const derived = original ? deriveStepPreview(original) : null;
    const summary = await summarizeListing(ran.output ?? "", {
      format: derived?.kind === "listing" ? derived.format : "dry-run",
      ...(args.maxLines !== undefined ? { maxLines: args.maxLines } : {}),
    });
    outcomes.push({ ok: true, previewStepId: ps.id, taskStepId, summary });
  }
  return outcomes;
}
