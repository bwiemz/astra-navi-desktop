import type { ToolHost } from "./agentTools.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  buildPreviewWorkflow,
  deriveStepPreview,
  formatPreviewSummary,
  pathBlankPlatforms,
  previewFigures,
  runPreviewListings,
  type ListingSummary,
  type PreviewSummaryItem,
} from "./savedTaskPreview.ts";
import { callOnlyLooks } from "./savedTaskJournal.ts";
import {
  exampleFullPath,
  isFullPath,
  isOfferableWorkflow,
  isSavedTask,
  isWholeRootValue,
  rootBlankReason,
} from "./savedTasks.ts";
import type { WorkflowSpec } from "./workflowRecorder.ts";
import {
  approveStepForKeys,
  type ExecuteWorkflowOptions,
  type StepApprovalFn,
  type WorkflowExecutionResult,
  type WorkflowRunner,
} from "./workflowRunner.ts";

/*
 * Running a saved task again. He said that when one deletes or changes things she must show
 * what it would do first and wait for his OK, and that for a server she asks before even
 * looking. So: a task whose every step is provably read-only runs straight through;
 * otherwise she asks to look (servers), runs the read-only listings made from the commands
 * themselves, shows one summary, and runs only on his yes. The listings are run again after
 * his yes: if what the task would change grew while he read, he is asked again, up to a few
 * times, then it stops.
 */

/** One failed run of a saved task, handed on so a later step can offer to repair it. */
export interface SavedTaskFailure {
  workflowId: string;
  stepId: string | null;
  reason: string;
  at: string;
}

export interface RunSavedTaskDeps {
  runner: WorkflowRunner;
  /** Puts a question to him; false when he says no or nobody can answer. */
  ask: ToolHost["ask"];
  /** Asked about any step he was not shown a summary of, as every other workflow does. */
  fallbackApprove: StepApprovalFn;
  policyContext: () => PolicyContext;
  onOutsideText: () => void;
  onVisualTaint?: ExecuteWorkflowOptions["onVisualTaint"];
  onFailure?: (failure: SavedTaskFailure) => void;
  dryRun?: boolean;
  /** Whether a local command runs under Windows rules (default: this PC). A remote one never does. */
  windows?: boolean;
  /** False when a question cannot be put to anyone (away, phone unreachable): nothing that needs an OK is then started. */
  canAsk?: () => boolean;
  /** Reads the task again, so what runs is what is on disk now, not what was listed earlier. */
  load: (id: string) => Promise<WorkflowSpec | null>;
  now?: () => Date;
  /**
   * The turn's stop. The listings and the run check it before every step: the step in flight
   * finishes, and no other starts once he has said stop.
   */
  signal?: AbortSignal;
  /** Awaited before every step of the listings and of the run: a hold for his words waits here. */
  beforeStep?: (index: number) => Promise<void>;
}

export type SavedTaskRunResult =
  | {
      ran: true;
      result: WorkflowExecutionResult;
      /** For each step he was shown a preview of, what it showed ("107 items, 41.3 GB"). */
      previews?: ReadonlyMap<string, string>;
    }
  | { ran: false; reason: string };

/** The longest text a blank may hold when the task runs. */
const MAX_BLANK_CHARS = 200;
/** How many times he is shown a summary before she gives up on a listing that keeps growing. */
const MAX_SUMMARIES = 3;

const notRun = (reason: string): SavedTaskRunResult => ({ ran: false, reason });

/** What one look at the task's changing steps found, for the summary and the re-check. */
interface Look {
  items: PreviewSummaryItem[];
  failures: { stepId: string; exactAction: string; reason: string }[];
}

function summaryOf(look: Look): Map<string, ListingSummary | "failed"> {
  const out = new Map<string, ListingSummary | "failed">();
  for (const item of look.items) if (item.preview !== "none") out.set(item.stepId, item.preview);
  for (const f of look.failures) out.set(f.stepId, "failed");
  return out;
}

/** True when anything he would be shown now is larger than, or a different kind of answer from, what he saw. */
function grewSince(before: Look, after: Look): boolean {
  const was = summaryOf(before);
  for (const [stepId, now] of summaryOf(after)) {
    const then = was.get(stepId);
    if (then === undefined) continue;
    if (then === "failed" || now === "failed") {
      if (then !== now) return true;
      continue;
    }
    if (now.lines > then.lines) return true;
    if (now.totalBytes !== null && then.totalBytes !== null && now.totalBytes > then.totalBytes) {
      return true;
    }
  }
  return false;
}

function blankTooLong(
  wf: WorkflowSpec,
  params: Readonly<Record<string, unknown>>,
  windows: boolean | undefined,
): string | null {
  for (const p of wf.params) {
    if (p.type !== "string") continue;
    const value = Object.hasOwn(params, p.name) ? params[p.name] : p.defaultValue;
    if (typeof value === "string" && value.length > MAX_BLANK_CHARS) {
      return `the blank "${p.name}" is longer than ${MAX_BLANK_CHARS} characters`;
    }
    if (typeof value === "string" && isWholeRootValue(value, windows)) {
      return rootBlankReason(p.name);
    }
  }
  return null;
}

/**
 * A blank that fills a path (where a `find` starts, an operand of `rm` or `du`) must hold a
 * full path. Inside the single quotes it sits in, `~` is not expanded and a relative folder
 * means the daemon's own folder: the preview would find nothing, or the run would clean a
 * different one. Returns the reason, or null.
 */
function blankNotFullPath(
  wf: WorkflowSpec,
  params: Readonly<Record<string, unknown>>,
  windows: boolean | undefined,
): string | null {
  const pathBlanks = pathBlankPlatforms(wf.steps, windows);
  for (const p of wf.params) {
    if (p.type !== "string" || !pathBlanks.has(p.name)) continue;
    const value = Object.hasOwn(params, p.name) ? params[p.name] : p.defaultValue;
    if (typeof value === "string" && !isFullPath(value, pathBlanks.get(p.name))) {
      return `the value for "${p.name}" must be a full path, like ${p.example ?? exampleFullPath()}, not "${value}".`;
    }
  }
  return null;
}

/**
 * The parameter schema of a saved task's tool, with what each blank held when it was saved
 * added to its description ("... (last time: /home/you/Downloads)"), so she can see what
 * a value looks like. A task saved before examples were kept is shown as it was.
 */
export function savedTaskParamsSchema(wf: WorkflowSpec): Record<string, unknown> {
  const schema = (
    wf.paramsSchema && typeof wf.paramsSchema === "object" && wf.paramsSchema["type"] === "object"
      ? structuredClone(wf.paramsSchema)
      : { type: "object", properties: {}, required: [] }
  ) as Record<string, unknown>;
  const properties = schema["properties"];
  if (typeof properties !== "object" || properties === null) return schema;
  for (const p of wf.params) {
    const prop = (properties as Record<string, unknown>)[p.name];
    if (p.example === undefined || typeof prop !== "object" || prop === null) continue;
    const prior = (prop as { description?: unknown }).description;
    const description = typeof prior === "string" && prior !== "" ? prior : p.description;
    (prop as Record<string, unknown>)["description"] = `${description} (last time: ${p.example})`;
  }
  return schema;
}

/**
 * Runs a saved task as he approved it. `listed` only names the task: it is read again from
 * disk and must still be exactly what he approved, and that one copy is what is previewed
 * and run. Nothing runs, listings included, until he has said yes to what would run.
 */
export async function runSavedTask(
  listed: WorkflowSpec,
  params: Readonly<Record<string, unknown>>,
  deps: RunSavedTaskDeps,
): Promise<SavedTaskRunResult> {
  const given = params ?? {};
  const wf = await deps.load(listed.id).catch(() => null);
  if (!wf || !isSavedTask(wf) || !isOfferableWorkflow(wf)) {
    return notRun("this saved task changed since you approved it");
  }
  const tooLong = blankTooLong(wf, given, deps.windows);
  if (tooLong) return notRun(tooLong);
  const notFull = blankNotFullPath(wf, given, deps.windows);
  if (notFull) return notRun(notFull);

  // Checks every blank against its pattern before anything runs, and says what each step does.
  // Before he has said OK to look, the gate must not read a server's files or kept copies
  // to word its question, so the context handed to these previews leaves that out.
  const withoutLook = (): PolicyContext => {
    const context = { ...deps.policyContext() };
    delete context.remoteLook;
    return context;
  };
  const policy = { policyContext: withoutLook };
  let plan: Awaited<ReturnType<WorkflowRunner["previewSpec"]>>;
  try {
    plan = await deps.runner.previewSpec(wf, given, policy);
  } catch (err) {
    return notRun(err instanceof Error ? err.message : String(err));
  }

  const asking = plan.steps.filter((s) => s.ok && s.decision === "ask");
  const taskKeys = asking.flatMap((s) => (s.approvalKey ? [s.approvalKey] : []));
  const exactOf = new Map(plan.steps.map((s) => [s.stepId, s.exactAction ?? s.stepId]));
  /** What the summary he said yes to showed for each step: carried into the result she is handed. */
  const previews = new Map<string, string>();
  const execute = async (): Promise<SavedTaskRunResult> => {
    // Steps covered by `taskKeys` were already explicitly confirmed by the owner in one batch
    // prompt above; avoid double-counting them against the anti-spam approval budget while
    // keeping full `approvalBudget` enforcement whenever no batch confirmation covers the run.
    const execPolicyContext =
      taskKeys.length > 0
        ? (): PolicyContext => ({ ...deps.policyContext(), previewOnly: true })
        : deps.policyContext;
    // No repair: a patched step would run unseen and re-save the task under a new digest.
    const result = await deps.runner.execute(wf, given, {
      approveStep: approveStepForKeys(taskKeys, deps.fallbackApprove),
      policyContext: execPolicyContext,
      onOutsideText: deps.onOutsideText,
      ...(deps.onVisualTaint ? { onVisualTaint: deps.onVisualTaint } : {}),
      ...(deps.dryRun !== undefined ? { dryRun: deps.dryRun } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.beforeStep ? { beforeStep: deps.beforeStep } : {}),
      noRepair: true,
    });
    // A run he stopped is not a broken tool: nothing is handed on to repair.
    if (!result.ok && deps.signal?.aborted !== true) {
      const failed = result.stepResults.find((r) => !r.ok);
      deps.onFailure?.({
        workflowId: wf.id,
        stepId: failed?.stepId ?? null,
        reason: result.reason ?? failed?.reason ?? `Workflow "${wf.id}" failed.`,
        at: (deps.now?.() ?? new Date()).toISOString(),
      });
    }
    return { ran: true, result, previews };
  };

  const windows = deps.windows ?? process.platform === "win32";
  // A step only looks when what it would run, with these blanks filled in, is provably
  // read-only (see `callOnlyLooks`). Every other step, one that could not be planned
  // included, may change something: it is never pre-approved by the look prompt, never
  // marked "only looks", and is covered by his one high-impact OK below.
  const onlyLooks = new Set(
    plan.steps.flatMap((s) =>
      s.ok && s.invocation && callOnlyLooks(s.invocation.tool, s.invocation.input, { windows })
        ? [s.stepId]
        : [],
    ),
  );
  const changing = wf.steps.filter((s) => !onlyLooks.has(s.id));
  // His words: whatever deletes or changes things is shown and waits for his OK, even when
  // the gate would let it through. Only a task with nothing to ask and nothing to change runs at once.
  if (asking.length === 0 && changing.length === 0) return execute();
  const canAsk = deps.canAsk ?? ((): boolean => true);
  if (!canAsk()) return notRun("nobody was there to answer, so I changed nothing");
  const noYes = (): SavedTaskRunResult =>
    notRun(
      canAsk()
        ? "I didn't get a yes, so I changed nothing"
        : "nobody was there to answer, so I changed nothing",
    );
  const preview = buildPreviewWorkflow(wf, { windows });
  let previewPlan: typeof plan | null = null;
  if (preview.spec.steps.length > 0) {
    try {
      previewPlan = await deps.runner.previewSpec(preview.spec, given, policy);
    } catch (err) {
      return notRun(err instanceof Error ? err.message : String(err));
    }
  }
  // Listings that would ask, and provably read-only steps that ask: looking first covers
  // both. A step that may change something is never put here, whatever the gate said.
  const lookSteps = (previewPlan?.steps ?? []).filter((s) => s.ok && s.decision === "ask");
  const lookKeys = lookSteps.flatMap((s) => (s.approvalKey ? [s.approvalKey] : []));
  const readOnlyAsking = asking.filter((s) => onlyLooks.has(s.stepId));
  const lookSensitive = [...lookSteps, ...readOnlyAsking].some((s) => s.sensitive === true);
  const lookActions = [
    ...lookSteps.map((s) => s.exactAction ?? s.stepId),
    ...readOnlyAsking.map((s) => exactOf.get(s.stepId) ?? s.stepId),
  ];
  if (lookActions.length > 0) {
    const yes = await deps.ask({
      title: "Let Astra look first?",
      detail: ["To check this task she would run:", ...lookActions.map((a) => `- ${a}`)].join("\n"),
      note: null,
      // A step the gate rates sensitive is pre-approved here too: it must be clicked, not Enter.
      sensitive: lookSensitive,
      rememberable: false,
      risk: lookSensitive ? "high-impact" : "read-only",
    });
    if (!yes) return noYes();
  }
  // Every step that asks only looks here (the rest are `changing`), so the look OK covers them.
  if (changing.length === 0) return execute();

  const look = async (): Promise<Look> => {
    const outcomes = await runPreviewListings({
      runner: deps.runner,
      task: wf,
      preview,
      params: given,
      policyContext: deps.policyContext,
      approveStep: approveStepForKeys(lookKeys, async () => false),
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.beforeStep ? { beforeStep: deps.beforeStep } : {}),
    });
    const items: PreviewSummaryItem[] = [];
    const failures: Look["failures"] = [];
    for (const step of changing) {
      const exactAction = exactOf.get(step.id) ?? step.tool ?? step.id;
      const outcome = outcomes.find((o) => o.taskStepId === step.id);
      // No listing (a tidy_storage, a window closed, a remote fetch): its exact action and
      // "no preview possible", still under the one high-impact OK.
      if (deriveStepPreview(step, { windows })?.kind !== "listing" || !outcome) {
        items.push({ stepId: step.id, exactAction, preview: "none" });
      } else if (outcome.ok) {
        items.push({ stepId: step.id, exactAction, preview: outcome.summary });
      } else {
        failures.push({ stepId: step.id, exactAction, reason: outcome.reason });
      }
    }
    return { items, failures };
  };

  let shown = await look();
  for (let prompts = 0; ; prompts += 1) {
    if (prompts >= MAX_SUMMARIES) {
      return notRun("what it would change kept growing while I checked");
    }
    // Every step, in its own order: a step that only looks can still stop the task, and a
    // failed look must stay beside the check that guards what follows it.
    const everyStep: PreviewSummaryItem[] = wf.steps.flatMap((step) => {
      const item = shown.items.find((i) => i.stepId === step.id);
      if (item) return [item];
      const failed = shown.failures.find((f) => f.stepId === step.id);
      if (failed) {
        return [
          {
            stepId: step.id,
            exactAction: failed.exactAction,
            preview: "none" as const,
            failure: failed.reason,
          },
        ];
      }
      return [
        {
          stepId: step.id,
          exactAction: exactOf.get(step.id) ?? step.tool ?? step.id,
          preview: "none" as const,
          // Only a provably read-only step carries the marker; others say "no preview possible".
          ...(onlyLooks.has(step.id) ? { onlyLooks: true } : {}),
        },
      ];
    });
    const detail = formatPreviewSummary(wf.name, everyStep);
    const yes = await deps.ask({
      title: `Run "${wf.name}"?`,
      detail,
      note: null,
      sensitive: asking.some((s) => s.sensitive === true),
      rememberable: false,
      // It covers changing steps, so it is never answerable with a stray Enter.
      risk: "high-impact",
    });
    if (!yes) return noYes();
    // Look again now that he has said yes: it may have grown while he was reading.
    const again = await look();
    if (!grewSince(shown, again)) break;
    shown = again;
  }
  for (const item of shown.items) {
    if (item.preview !== "none") previews.set(item.stepId, previewFigures(item.preview));
  }
  return execute();
}

/** The longest reply a finished saved task hands back, and the most of one step's output in it. */
const MAX_RESULT_CHARS = 1500;
const MAX_STEP_OUTPUT_CHARS = 300;

const oneLine = (text: string, limit: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
};

/**
 * What she is told after a saved task ran: how many steps were done and what each said,
 * short. Never the workflow itself: its spec and revisions came to about 3,500 characters
 * and, in a 16k window, helped push the next reply out. It starts with "Ran", so no check
 * that reads a reply for failure can take its step output ("0 failed") for a failed run.
 */
export function describeSavedTaskRun(
  wf: WorkflowSpec,
  result: WorkflowExecutionResult,
  previews?: ReadonlyMap<string, string>,
): string {
  const toolOf = new Map(wf.steps.map((s) => [s.id, s.tool ?? s.id]));
  const done = result.stepResults.filter((s) => s.ok).length;
  const head = `Ran the saved task "${wf.name}": ${done} of ${wf.steps.length} steps done.`;
  const lines: string[] = [];
  let size = head.length;
  for (const [i, step] of result.stepResults.entries()) {
    const text = whatStepSaid(step, previews);
    const what = step.ok ? "done" : "failed";
    const line = `${i + 1}. ${toolOf.get(step.stepId) ?? step.stepId}: ${what}${text ? ` — ${text}` : ""}`;
    const left = result.stepResults.length - i - 1;
    // Leave room for the "more steps" line, so the whole reply stays inside the cap.
    if (size + 1 + line.length > MAX_RESULT_CHARS - (left > 0 ? 40 : 0)) {
      const more = result.stepResults.length - i;
      lines.push(`…and ${more} more step${more === 1 ? "" : "s"}.`);
      break;
    }
    lines.push(line);
    size += 1 + line.length;
  }
  return [head, ...lines].join("\n").slice(0, MAX_RESULT_CHARS);
}

/** What one step that ran said, short: for a step that worked, with what its listing showed. */
function whatStepSaid(
  step: WorkflowExecutionResult["stepResults"][number],
  previews?: ReadonlyMap<string, string>,
): string {
  const shownFigures = step.ok ? previews?.get(step.stepId) : undefined;
  const said = oneLine(
    step.ok ? (step.output ?? "") : (step.reason ?? step.output ?? ""),
    MAX_STEP_OUTPUT_CHARS,
  );
  // What the listing showed is what she may say about the amount: the step's own output
  // (often nothing, for a delete) says none, and she would invent one. Worded as what the
  // step did, never "preview": a 9B read that word as "only a preview ran" and offered to
  // delete files already gone.
  return shownFigures === undefined
    ? said
    : `it acted on what the listing showed: ${shownFigures}${said ? `; ${said}` : ""}`;
}

/**
 * What she is told when a run of a saved task, workflow or skill was stopped (he said stop,
 * pressed the button, or the job was cancelled): each step in order, as done, cut off while
 * running, or never started. The record of an interruption quotes it, so it says what really
 * happened: a step cut off may have partly happened, and nothing after the stop ran. It starts
 * with "Stopped before it finished", which every check that decides a result failed reads as
 * not finished, so she never calls the job done.
 */
export function describeStoppedRun(
  wf: WorkflowSpec,
  params: Readonly<Record<string, unknown>>,
  result: WorkflowExecutionResult,
  previews?: ReadonlyMap<string, string>,
): string {
  const resultOf = new Map(result.stepResults.map((r) => [r.stepId, r]));
  const done = result.stepResults.filter((r) => r.ok).length;
  const head = `Stopped before it finished: ${done} of ${wf.steps.length} steps of "${wf.name}" done; nothing ran after the stop.`;
  const lines: string[] = [];
  let size = head.length;
  for (const [i, step] of wf.steps.entries()) {
    const ran = resultOf.get(step.id);
    let state: string;
    if (ran?.ok) {
      const said = whatStepSaid(ran, previews);
      state = said ? `done — ${said}` : "done";
    } else if (!ran || (ran.cancelled === true && ran.reachedTool !== true)) {
      state = "not started";
    } else if (ran.cancelled === true) {
      state = "cut off by the stop while running: it may have partly happened";
    } else {
      const said = whatStepSaid(ran);
      state = said ? `failed — ${said}` : "failed";
    }
    const line = `${i + 1}. ${stepText(step, params)} — ${state}`;
    const left = wf.steps.length - i - 1;
    // Leave room for the "more steps" line, so the whole reply stays inside the cap.
    if (size + 1 + line.length > MAX_RESULT_CHARS - (left > 0 ? 40 : 0)) {
      const more = wf.steps.length - i;
      lines.push(`…and ${more} more step${more === 1 ? "" : "s"}.`);
      break;
    }
    lines.push(line);
    size += 1 + line.length;
  }
  return [head, ...lines].join("\n").slice(0, MAX_RESULT_CHARS);
}

const STEP_TEXT_CHARS = 120;

/** What a step does, in a few words: its tool and the start of its command or action, blanks filled in. */
function stepText(
  step: WorkflowSpec["steps"][number],
  params: Readonly<Record<string, unknown>>,
): string {
  const tool = step.tool ?? "run_command";
  const raw = step.args["command"] ?? step.args["action"] ?? step.command ?? step.action ?? "";
  const filled = String(raw).replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
  return `${tool}: ${oneLine(filled, STEP_TEXT_CHARS)}`;
}

/**
 * What she is told when a saved task stopped on a failing step: which step failed and why,
 * and which steps never ran. A failing check ends the task on purpose (it may be a guard
 * before a delete), so she must be able to say that the later steps did not happen. It starts
 * with "That failed", so every check that decides a result failed reads it as one. A run that
 * was stopped is described by `describeStoppedRun` instead.
 */
export function describeSavedTaskFailure(
  wf: WorkflowSpec,
  params: Readonly<Record<string, unknown>>,
  result: WorkflowExecutionResult,
  previews?: ReadonlyMap<string, string>,
): string {
  if (result.cancelled === true) return describeStoppedRun(wf, params, result, previews);
  const failedResult = result.stepResults.find((r) => !r.ok);
  const reason = oneLine(
    result.reason ?? failedResult?.reason ?? `Workflow "${wf.id}" failed.`,
    MAX_STEP_OUTPUT_CHARS,
  ).replace(/\.$/, "");
  const failedAt = failedResult ? wf.steps.findIndex((s) => s.id === failedResult.stepId) : -1;
  const failedStep = wf.steps[failedAt];
  if (failedAt < 0 || !failedStep) return `That failed: ${reason}.`;
  const notRun = wf.steps.flatMap((s, i) =>
    i > failedAt ? [`step ${i + 1} (${stepText(s, params)})`] : [],
  );
  const head = `That failed at step ${failedAt + 1} of ${wf.steps.length} (${stepText(failedStep, params)}): ${reason}.`;
  return notRun.length > 0 ? `${head} Not run: ${notRun.join(", ")}.` : head;
}
