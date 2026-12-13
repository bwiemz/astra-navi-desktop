import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { z } from "zod";
import { guarded, type ToolHost } from "./agentTools.ts";
import { TOOLS, type PolicyContext } from "./permissions.ts";
import { withoutSecrets } from "./secrets.ts";
import type { SavedTaskJournal } from "./savedTaskJournal.ts";
import {
  buildPreviewWorkflow,
  deriveStepPreview,
  formatPreviewSummary,
  PREVIEW_RUN_OPTIONS,
  summarizeListing,
  type PreviewSummaryItem,
} from "./savedTaskPreview.ts";
import { OWN_MACHINE_TOOLS, SAVED_TASK_PARAM_PATTERN, withSavedTaskMarker } from "./savedTasks.ts";
import { defineChatSessionFunction } from "./toolFunction.ts";
import {
  FORBIDDEN_PARAM_NAMES,
  WorkflowSpecSchema,
  type WorkflowRecorder,
  type WorkflowSpec,
} from "./workflowRecorder.ts";
import { describeWorkflowInvocation, type WorkflowRunner } from "./workflowRunner.ts";

/** Steps and blanks a saved task may have, and the longest any text in it may be. */
const MAX_STEPS = 60;
const MAX_BLANKS = 24;
const MAX_TEXT = 400;
const BLANK_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
/** The same spelling the runner fills in at run time. */
const BLANK_USE = /\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g;
const FOREIGN_STEP_PREFIXES = ["workflow:", "skill:", "mcp:", "plugin:"];

const ArgValue = z.union([z.string(), z.number(), z.boolean()]);

export const SaveTaskDraftSchema = z.object({
  name: z.string(),
  description: z.string(),
  params: z
    .array(
      z.object({
        name: z.string(),
        type: z.enum(["string", "number", "boolean"]),
        description: z.string(),
        example: z.string().optional(),
      }),
    )
    .optional(),
  steps: z.array(z.object({ tool: z.string(), args: z.record(z.string(), ArgValue) })),
});
export type SaveTaskDraft = z.infer<typeof SaveTaskDraftSchema>;

/** Every string the draft holds, with a plain name for where it is. */
function draftStrings(draft: SaveTaskDraft): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [
    { where: "the name", text: draft.name },
    { where: "the description", text: draft.description },
  ];
  for (const p of draft.params ?? []) {
    out.push({ where: `the blank "${p.name}"`, text: p.description });
    if (p.example !== undefined)
      out.push({ where: `the example for "${p.name}"`, text: p.example });
  }
  draft.steps.forEach((s, i) => {
    for (const [key, value] of Object.entries(s.args)) {
      if (typeof value === "string") out.push({ where: `step ${i + 1} (${key})`, text: value });
    }
  });
  return out;
}

/**
 * Whether the blank at `at` is the entire content of a single-quoted span, as in
 * `'{{folder}}'`. Walks the shell's own quoting (backslash escapes outside single quotes,
 * double quotes, single quotes) so that `''{{x}}''`, `'/a/'{{x}}'/b'`, `"{{x}}"` and
 * `\'{{x}}'` are all refused: in each the filled-in text would sit outside single quotes,
 * where a space or a wildcard in it would split or widen the command.
 */
function isWholeSingleQuotedWord(command: string, at: number, length: number): boolean {
  let state: "none" | "single" | "double" = "none";
  let opened = -1;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (state === "single") {
      if (ch === "'") {
        if (opened === at - 1 && i === at + length) return true;
        state = "none";
      }
    } else if (ch === "\\") {
      i += 1;
    } else if (state === "double") {
      if (ch === '"') state = "none";
    } else if (ch === "'") {
      state = "single";
      opened = i;
    } else if (ch === '"') {
      state = "double";
    }
  }
  return false;
}

/**
 * Checks a draft before anything is built. Each refusal is a plain reason she can act on:
 * correct the draft, or tell him she could not save it. The tool-and-machine check is a
 * sanity bound, not proof (a command can run anything); the real safeguard is that he reads
 * every exact command before saying yes.
 */
export function checkSaveDraft(
  draft: SaveTaskDraft,
  journal: SavedTaskJournal,
  existingNames: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  const refuse = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  const sources = journal.foreignTaintSources();
  if (sources.length > 0) {
    return refuse(
      `this conversation read text from outside your own machines (${sources.join(", ")}), so it can't be saved here. Do it again in a fresh conversation and save it then.`,
    );
  }
  const name = draft.name.trim();
  if (existingNames.some((n) => n.trim().toLowerCase() === name.toLowerCase())) {
    return refuse(`a task named "${name}" is already saved. Pick a different name.`);
  }
  if (name.length < 1 || name.length > 120) {
    return refuse("the name must be 1 to 120 characters.");
  }
  if (draft.description.length > 400) {
    return refuse("the description is longer than 400 characters. Make it shorter.");
  }
  if (draft.steps.length === 0 || draft.steps.length > MAX_STEPS) {
    return refuse(
      `a saved task needs 1 to ${MAX_STEPS} steps, and this has ${draft.steps.length}.`,
    );
  }

  const used = journal.entries().filter((e) => e.ok);
  for (const [i, step] of draft.steps.entries()) {
    const label = `step ${i + 1} (${step.tool})`;
    if (
      FOREIGN_STEP_PREFIXES.some((p) => step.tool.startsWith(p)) ||
      step.tool === TOOLS.saveTask
    ) {
      return refuse(`${label} is not a kind of action a saved task can repeat.`);
    }
    if (!used.some((e) => e.tool === step.tool)) {
      return refuse(
        `${label} uses "${step.tool}", which was not used successfully in this conversation, so it can't be part of the saved task.`,
      );
    }
    const machine = step.args["machine"];
    if (
      step.tool === TOOLS.remote &&
      typeof machine === "string" &&
      !used.some((e) => e.tool === TOOLS.remote && e.args["machine"] === machine)
    ) {
      return refuse(
        `${label} is on the machine "${machine}", which was not used successfully in this conversation.`,
      );
    }
  }

  const blanks = draft.params ?? [];
  if (blanks.length > MAX_BLANKS) {
    return refuse(
      `a saved task can have at most ${MAX_BLANKS} blanks, and this has ${blanks.length}.`,
    );
  }
  const declared = new Set<string>();
  for (const p of blanks) {
    if (!BLANK_NAME.test(p.name) || p.name.length > 60 || FORBIDDEN_PARAM_NAMES.has(p.name)) {
      return refuse(
        `"${p.name}" is not a usable blank name. Use letters, digits and underscores, starting with a letter.`,
      );
    }
    if (declared.has(p.name)) return refuse(`the blank "${p.name}" is declared twice.`);
    if (p.description.length < 1 || p.description.length > 200) {
      return refuse(`the description of the blank "${p.name}" must be 1 to 200 characters.`);
    }
    declared.add(p.name);
  }
  const usedBlanks = new Set<string>();
  for (const [i, step] of draft.steps.entries()) {
    for (const [key, value] of Object.entries(step.args)) {
      if (typeof value !== "string") continue;
      for (const m of value.matchAll(BLANK_USE)) {
        const blank = m[1] ?? "";
        usedBlanks.add(blank);
        if (!declared.has(blank)) {
          return refuse(
            `step ${i + 1} uses {{${blank}}}, which is not one of the declared blanks.`,
          );
        }
        const isCommand =
          key === "command" && (step.tool === TOOLS.runCommand || step.tool === TOOLS.remote);
        const at = m.index;
        if (isCommand && !isWholeSingleQuotedWord(value, at, m[0].length)) {
          return refuse(
            `step ${i + 1} must write the blank inside single quotes, as '{{${blank}}}', so what is filled in cannot change the command.`,
          );
        }
      }
    }
  }
  for (const blank of declared) {
    if (!usedBlanks.has(blank))
      return refuse(`the blank "${blank}" is declared but no step uses it.`);
  }

  for (const { where, text } of draftStrings(draft)) {
    if (text.length > MAX_TEXT) {
      return refuse(
        `${where} is longer than ${MAX_TEXT} characters, and saving would cut it. Make it shorter.`,
      );
    }
    if (withoutSecrets(text) !== text) {
      return refuse(
        `${where} contains what looks like a secret (a key, token or password), which can't be saved.`,
      );
    }
  }
  return { ok: true };
}

export interface SaveTaskToolDeps {
  /** Read at the moment of the call, never kept: a latch may have turned on since. */
  journal: () => SavedTaskJournal;
  recorder: WorkflowRecorder;
  runner: WorkflowRunner;
  policyContext: () => PolicyContext;
}

/** Which of his own machines' tools produced text in this conversation, e.g. "run_command, remote on pve". */
function ownMachineSources(journal: SavedTaskJournal): string {
  const names = new Set<string>();
  for (const e of journal.entries()) {
    if (!e.ok || !OWN_MACHINE_TOOLS.has(e.tool)) continue;
    const machine = e.args["machine"];
    names.add(
      e.tool === TOOLS.remote && typeof machine === "string" ? `remote on ${machine}` : e.tool,
    );
  }
  return names.size > 0 ? [...names].join(", ") : "your own machines";
}

type BlankValue = string | number | boolean;

/** The value each blank takes for the preview, or the name of the first blank with no usable one. */
function exampleValues(
  draft: SaveTaskDraft,
): { values: Record<string, BlankValue> } | { missing: string } {
  const values: Record<string, BlankValue> = {};
  const pattern = new RegExp(SAVED_TASK_PARAM_PATTERN);
  for (const p of draft.params ?? []) {
    const raw = p.example;
    if (raw === undefined) return { missing: p.name };
    if (p.type === "string") {
      if (raw.length > 200 || !pattern.test(raw)) return { missing: p.name };
      values[p.name] = raw;
    } else if (p.type === "number") {
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n)) return { missing: p.name };
      values[p.name] = n;
    } else {
      if (raw !== "true" && raw !== "false") return { missing: p.name };
      values[p.name] = raw === "true";
    }
  }
  return { values };
}

function buildSpec(draft: SaveTaskDraft, base: WorkflowSpec): WorkflowSpec {
  const blanks = draft.params ?? [];
  const params = blanks.map((p) => ({
    name: p.name,
    type: p.type,
    description: p.description,
    required: true,
    ...(p.type === "string" ? { pattern: SAVED_TASK_PARAM_PATTERN } : {}),
  }));
  const properties = Object.fromEntries(
    params.map((p) => [
      p.name,
      {
        type: p.type,
        description: p.description,
        ...(p.pattern ? { pattern: p.pattern } : {}),
      },
    ]),
  );
  return WorkflowSpecSchema.parse({
    ...base,
    params,
    paramsSchema: { type: "object", properties, required: params.map((p) => p.name) },
    status: "proposed",
    untrusted: true,
    ratifiedAt: null,
  });
}

/** What he is shown for the rules today, and the exact actions, as plain text. */
async function describeForApproval(
  deps: SaveTaskToolDeps,
  draft: SaveTaskDraft,
  wf: WorkflowSpec,
): Promise<string> {
  const lines: string[] = [];
  if (draft.description) lines.push(draft.description, "");
  lines.push("Once saved, it will be offered as a task from now on.", "");

  const blanks = draft.params ?? [];
  if (blanks.length > 0) {
    lines.push("Blanks (filled in each time):");
    for (const p of blanks) {
      lines.push(
        `- ${p.name} (${p.type}): ${p.description}${p.example !== undefined ? ` - this time: ${p.example}` : ""}`,
      );
    }
    lines.push("");
  }

  const examples = exampleValues(draft);
  const values = "values" in examples ? examples.values : {};
  // Without an example for every blank the exact text is the template; say so.
  const exact = await deps.runner
    .previewSpec(wf, values, { policyContext: deps.policyContext })
    .catch(() => null);
  lines.push("Exact steps:");
  wf.steps.forEach((s, i) => {
    const p = exact?.steps[i];
    // The template keeps every field (the machine too) with {{blank}} left in.
    const text =
      p?.ok && p.exactAction
        ? p.exactAction
        : describeWorkflowInvocation({ tool: s.tool ?? "", input: s.args });
    lines.push(
      `${i + 1}. ${text}${p && !p.ok && p.reason ? ` (could not be checked: ${p.reason})` : ""}`,
    );
  });
  lines.push("");

  if ("missing" in examples) {
    lines.push(`preview not run: no usable example for ${examples.missing}`);
  } else {
    lines.push(...(await runListings(deps, wf, values)));
  }
  return lines.join("\n");
}

/** Runs the read-only listings the gate allows without asking, and says what each found. */
async function runListings(
  deps: SaveTaskToolDeps,
  wf: WorkflowSpec,
  values: Record<string, BlankValue>,
): Promise<string[]> {
  const changing = wf.steps.filter((s) => deriveStepPreview(s) !== null);
  if (changing.length === 0) return ["Nothing in it changes anything."];
  const { spec, previewOf } = buildPreviewWorkflow(wf);
  const notes: string[] = [];
  const items: PreviewSummaryItem[] = [];
  const exactOf = new Map<string, string>();
  const original = await deps.runner
    .previewSpec(wf, values, { policyContext: deps.policyContext })
    .catch(() => null);
  original?.steps.forEach((p) => {
    if (p.exactAction) exactOf.set(p.stepId, p.exactAction);
  });
  for (const s of changing) {
    if (deriveStepPreview(s)?.kind === "none") {
      items.push({
        stepId: s.id,
        exactAction: exactOf.get(s.id) ?? s.tool ?? s.id,
        preview: "none",
      });
    }
  }
  if (spec.steps.length > 0) {
    try {
      const asks = await deps.runner.previewSpec(spec, values, {
        policyContext: deps.policyContext,
      });
      const result = await deps.runner.execute(spec, values, {
        ...PREVIEW_RUN_OPTIONS,
        approveStep: async () => false,
        policyContext: deps.policyContext,
      });
      for (const [idx, ps] of spec.steps.entries()) {
        const taskStepId = previewOf.get(ps.id) ?? ps.id;
        const exactAction = exactOf.get(taskStepId) ?? taskStepId;
        const ran = result.stepResults.find((r) => r.stepId === ps.id);
        if (asks.steps[idx]?.decision === "ask") {
          notes.push(`${exactAction}: not run: looking there needs your OK`);
        } else if (!ran || !ran.ok) {
          notes.push(
            `${exactAction}: the preview failed (${ran?.reason ?? result.reason ?? "no answer"})`,
          );
        } else {
          const output = ran.output ?? "";
          const original = wf.steps.find((x) => x.id === taskStepId);
          const derived = original ? deriveStepPreview(original) : null;
          const summary = await summarizeListing(output, {
            format: derived?.kind === "listing" ? derived.format : "dry-run",
          });
          items.push({ stepId: taskStepId, exactAction, preview: summary });
        }
      }
    } catch (err) {
      notes.push(
        `the preview could not be run (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  const out: string[] = [];
  if (items.length > 0) out.push(formatPreviewSummary(wf.name, items));
  const ranAll = items.filter((i) => i.preview !== "none");
  if (ranAll.length > 0 && ranAll.every((i) => i.preview !== "none" && i.preview.lines === 0)) {
    out.push("nothing matches now (expected right after doing it)");
  }
  out.push(...notes);
  return out;
}

/**
 * `save_task`: she drafts the steps of a task he just confirmed went right as rules with
 * blanks; code checks the draft, saves it as a proposed workflow, shows him what the rules
 * select today, and asks once. Only his yes saves and ratifies it.
 */
export function createSaveTaskTool(
  host: ToolHost,
  deps: SaveTaskToolDeps,
): ChatSessionModelFunctions {
  return {
    [TOOLS.saveTask]: defineChatSessionFunction({
      description:
        "Save the steps you just did as a task he can ask for again, but only after he has confirmed it went right. Write the steps as rules with blanks (one find ... -delete, not 400 single deletes), using {{blank}} for what changes each time, and always inside single quotes in a command: '{{folder}}'. Give each blank an example, the value used this time. He is shown every exact action and asked once.",
      params: {
        type: "object",
        properties: {
          name: { type: "string", description: "A short name for the task." },
          description: {
            type: "string",
            description: "What it does, in his words, so you can recognise 'do that again'.",
          },
          params: {
            type: "array",
            description: "The blanks: what changes from one run to the next.",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                type: { enum: ["string", "number", "boolean"] },
                description: { type: "string" },
                example: { type: "string", description: "The value used this time." },
              },
              required: ["name", "type", "description"],
            },
          },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                tool: { type: "string" },
                args: {
                  type: "object",
                  description: "The tool's arguments, with {{blank}} where it varies.",
                },
              },
              required: ["tool", "args"],
            },
          },
        },
        required: ["name", "description", "steps"],
      },
      handler: guarded<unknown>(
        host,
        TOOLS.saveTask,
        () => "Saving a task",
        async (raw) => {
          const parsed = SaveTaskDraftSchema.safeParse(raw);
          if (!parsed.success) {
            return `That failed: the draft is not complete (${parsed.error.issues[0]?.message ?? "bad shape"}). Give name, description, params and steps with tool and args.`;
          }
          const draft = parsed.data;
          // Read now, not earlier: a latch may have turned on since this tool was built.
          const journal = deps.journal();
          const existing = (await deps.recorder.list()).map((w) => w.name);
          const checked = checkSaveDraft(draft, journal, existing);
          if (!checked.ok) return `That failed: ${checked.reason}`;

          const name = draft.name.trim();
          const outsideText = journal.anyOutsideText();
          const compiled = await deps.recorder.compileLiveTraceToWorkflow(
            { name, description: draft.description, mode: "agent_run" },
            draft.steps.map((s) => ({
              tool: s.tool,
              args: s.args,
              ok: true,
              readOutsideText: outsideText,
            })),
          );
          if (compiled.recordedSteps !== draft.steps.length) {
            return "That failed: some steps cannot be part of a saved task (the recorder skips them), so nothing was saved.";
          }
          const changedArgs = compiled.spec.steps.findIndex((s, i) =>
            Object.entries(draft.steps[i]?.args ?? {}).some(([k, v]) => s.args[k] !== v),
          );
          if (changedArgs >= 0) {
            return `That failed: step ${changedArgs + 1} would have been changed in saving (something was cut or hidden), so nothing was saved.`;
          }
          const proposed = buildSpec(draft, compiled.spec);
          try {
            await deps.recorder.saveNew(proposed);
          } catch (err) {
            return `That failed: ${err instanceof Error ? err.message : String(err)}`;
          }

          let saved = false;
          try {
            const detail = await describeForApproval(deps, draft, proposed);
            const outsideLine = outsideText
              ? `\n\nIt read output from: ${ownMachineSources(journal)}.`
              : "";
            const yes = await host.ask({
              title: `Save "${name}" as a task?`,
              detail: `${detail}${outsideLine}`,
              note: null,
              sensitive: false,
              rememberable: false,
              risk: "modify",
            });
            if (!yes) return "Not saved: the user said no.";
            const updated = await deps.runner.ratifyWorkflow(proposed.id);
            const marked = withSavedTaskMarker(
              updated,
              updated.provenanceClass === "outside_tainted",
            );
            await deps.recorder.save(marked);
            saved = true;
            return `Saved "${name}". Next time, ask for it and I'll run it, showing what it would change first.`;
          } catch (err) {
            return `That failed: ${err instanceof Error ? err.message : String(err)}`;
          } finally {
            // Nothing stays half-saved: a no, an error or a failed ratification removes it.
            if (!saved) await deps.runner.removeWorkflow(proposed.id).catch(() => false);
          }
        },
      ),
    }),
  } as ChatSessionModelFunctions;
}
