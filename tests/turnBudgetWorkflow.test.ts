/**
 * Saved-task (workflow) steps are never budget-limited: the step executor's tool host is given
 * no turn budget, and there is no module-level budget, so a task the chat turn started keeps
 * running after the turn's own time ran out.
 *
 * The daemon is built with every budget at zero, so any step the gate counted would be declined.
 * The steps run through `createDaemonWorkflowStepExecutor`, as the runner runs them. Those steps
 * start no turn, so a budget the brain gave by default would not show here: the executor's own
 * source is checked as well, for any turn budget at all.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkflowSpec, WorkflowStep } from "../src/core/workflowRecorder.ts";
import { createDaemonWorkflowStepExecutor } from "../src/core/workflowRunner.ts";
import { BUDGET_DECLINE_RESULT } from "../src/core/turnBudget.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { readModuleTreeSync } from "./helpers/readModuleTree.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describe("a saved task is not limited by a turn's budget", () => {
  it("a saved task's second step runs although the turn's budget ran out during the first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-wf-budget-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      turnBudgets: { spoken: 0, typed: 0, event: 0, away: 0 },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const steps = [
      { id: "first", tool: "calculate", args: { expression: "2 + 2" } },
      { id: "second", tool: "calculate", args: { expression: "3 + 4" } },
    ] as unknown as WorkflowStep[];
    const workflow = { id: "wf-budget", name: "Two sums", steps } as unknown as WorkflowSpec;
    const execute = createDaemonWorkflowStepExecutor(daemon);
    const outputs: string[] = [];
    for (const step of steps) {
      const result = await execute({
        workflow,
        step,
        renderedArgs: step.args as Record<string, unknown>,
        params: {},
        dryRun: false,
        policyContext: { workspace: dir },
        onOutsideText: () => undefined,
        invocation: { tool: step.tool, input: step.args },
      } as Parameters<typeof execute>[0]);
      expect(result).toMatchObject({ ok: true });
      outputs.push(JSON.stringify(result));
    }
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toContain("4");
    expect(outputs[1]).toContain("7");
    for (const output of outputs) expect(output).not.toContain(BUDGET_DECLINE_RESULT);
  });

  it("the step executor gives its tool host no turn budget, and no budget is made in the runner", () => {
    const file = join(process.cwd(), "src/core/workflowRunner.ts");
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const executor = source.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && node.name?.text === "createDaemonWorkflowStepExecutor",
    );
    if (!executor?.body) throw new Error("createDaemonWorkflowStepExecutor not found");
    const body = executor.body.getText(source);
    // The body builds the steps' tool host: a turn budget given to it would be named here.
    expect(body).toContain("const host: ToolHost = {");
    expect(body).not.toMatch(/turnBudget/i);
    expect(source.getFullText()).not.toMatch(/\bcreateTurnBudget\b/);
    expect(readModuleTreeSync(process.cwd(), "src/core/workflowRunner.ts")).not.toMatch(
      /\bcreateTurnBudget\b/,
    );
  });
});
