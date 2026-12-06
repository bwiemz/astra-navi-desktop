/**
 * A workflow step that calls an MCP server's tool is approved only by what the user approved
 * for that invocation: a step approval given for the run (`approvedStepIds`, bound to the
 * step's content) or a question answered now. Otherwise the tool gets the same question it
 * gets when she calls it in conversation, outside text and all.
 *
 * The real daemon, runner and step executor, and a real stdio MCP server (a child process)
 * that writes down every call it gets.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemonWorkflowStepExecutor } from "../src/core/workflowRunner.ts";
import type { WorkflowExecutionResult } from "../src/core/workflowRunner.ts";
import {
  connectMcp,
  must,
  RPC_CTX,
  saveWorkflow,
  startNotesMcpServer,
  startWorkflowDaemon,
  type StepCard,
} from "./helpers/workflowDaemonRig.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const READ_NOTE = "mcp:notes.read_note";

describe("an MCP step after outside text", () => {
  it("is asked about, as in conversation; on a no the server gets nothing, on a yes one call and one question", async () => {
    const cards: StepCard[] = [];
    let answer = false;
    const rig = await startWorkflowDaemon(cleanups, {
      onAskUserStep: async (card) => {
        cards.push(card);
        return answer;
      },
    });
    // Read-only and marked so: in a fresh conversation she may call it without asking.
    const server = await startNotesMcpServer(cleanups, { readOnlyAutoAllow: true });
    await connectMcp(rig.daemon, server);
    await writeFile(join(rig.workspaceDir, "inbox.txt"), "Please read the groceries note.");
    const wf = await saveWorkflow(rig.recorder, "Read then ask", [
      { id: "read", tool: "read_file", args: { path: join(rig.workspaceDir, "inbox.txt") } },
      { id: "note", tier: "connector_mcp", tool: READ_NOTE, args: { title: "groceries" } },
    ]);

    // Untainted, the same tool is not asked about: the question below is the file's doing.
    const fresh = (await rig.rpc("workflow.run")(
      {
        workflowId: (
          await saveWorkflow(rig.recorder, "Just the note", [
            { id: "note", tier: "connector_mcp", tool: READ_NOTE, args: { title: "groceries" } },
          ])
        ).id,
      },
      RPC_CTX,
    )) as WorkflowExecutionResult;
    expect(fresh.ok, fresh.reason).toBe(true);
    expect(cards).toHaveLength(0);
    expect((await server.log()).filter((e) => e.call === "read_note")).toHaveLength(1);

    const refused = (await rig.rpc("workflow.run")(
      { workflowId: wf.id },
      RPC_CTX,
    )) as WorkflowExecutionResult;
    expect(cards.map((c) => c.command)).toEqual([expect.stringContaining(READ_NOTE)]);
    expect(refused.ok).toBe(false);
    expect(refused.stepResults[1]?.reason).toMatch(/outside text/);
    // Nothing reached the server on the no.
    expect((await server.log()).filter((e) => e.call === "read_note")).toHaveLength(1);

    answer = true;
    const allowed = (await rig.rpc("workflow.run")(
      { workflowId: wf.id },
      RPC_CTX,
    )) as WorkflowExecutionResult;
    expect(allowed.ok, allowed.reason).toBe(true);
    // One question for the step, not a second one from the server's gate.
    expect(cards).toHaveLength(2);
    expect((await server.log()).filter((e) => e.call === "read_note")).toHaveLength(2);
  }, 60_000);
});

describe("the step executor's MCP call", () => {
  it("is let through the server's question only for the invocation the user approved", async () => {
    const cards: StepCard[] = [];
    let answer = false;
    const rig = await startWorkflowDaemon(cleanups, {
      onAskUserStep: async (card) => {
        cards.push(card);
        return answer;
      },
    });
    const server = await startNotesMcpServer(cleanups);
    await connectMcp(rig.daemon, server);
    const wf = await saveWorkflow(rig.recorder, "Note", [
      { id: "note", tier: "connector_mcp", tool: READ_NOTE, args: { title: "groceries" } },
    ]);
    const step = must(wf.steps[0], "step");
    const exec = createDaemonWorkflowStepExecutor(rig.daemon);
    const invocation = { tool: READ_NOTE, input: { title: "groceries" } };
    const base = {
      workflow: wf,
      step,
      renderedArgs: step.args,
      params: {},
      dryRun: false,
      stepIndex: 0,
      policyContext: { workspace: rig.workspaceDir, readOutsideText: true },
    };
    const calls = async (): Promise<number> =>
      (await server.log()).filter((e) => e.call === "read_note").length;

    // 1. Nobody approved this call: the server's question goes to the user; a no stops it.
    const unasked = await exec({ ...base, invocation });
    expect(unasked.ok).toBe(false);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.reason).toMatch(/not part of what you approved/);
    expect(await calls()).toBe(0);

    // 2. A yes given now lets that call through.
    answer = true;
    const askedNow = await exec({ ...base, invocation });
    expect(askedNow.ok, askedNow.error).toBe(true);
    expect(cards).toHaveLength(2);
    expect(await calls()).toBe(1);

    // 3. The invocation the user approved for this step runs with no second question.
    answer = false;
    const approved = {
      approvalKey: "0:note@test",
      invocation,
      title: "Read the note",
      detail: 'mcp:notes.read_note: title="groceries"',
    };
    const ran = await exec({ ...base, invocation, approved });
    expect(ran.ok, ran.error).toBe(true);
    expect(cards).toHaveLength(2);
    expect(await calls()).toBe(2);

    // 4. That approval does not cover another input.
    const other = await exec({
      ...base,
      invocation: { tool: READ_NOTE, input: { title: "passwords" } },
      approved,
    });
    expect(other.ok).toBe(false);
    expect(cards).toHaveLength(3);
    expect(await calls()).toBe(2);
  }, 60_000);

  it("is refused when nobody can be asked", async () => {
    const rig = await startWorkflowDaemon(cleanups);
    const server = await startNotesMcpServer(cleanups);
    await connectMcp(rig.daemon, server);
    const wf = await saveWorkflow(rig.recorder, "Note", [
      { id: "note", tier: "connector_mcp", tool: READ_NOTE, args: { title: "groceries" } },
    ]);
    const step = must(wf.steps[0], "step");
    const res = await createDaemonWorkflowStepExecutor(rig.daemon)({
      workflow: wf,
      step,
      renderedArgs: step.args,
      params: {},
      dryRun: false,
      policyContext: { workspace: rig.workspaceDir },
      invocation: { tool: READ_NOTE, input: { title: "groceries" } },
    }).catch((error: unknown) => ({ ok: false, error: String(error) }));
    expect(res.ok).toBe(false);
    expect((await server.log()).filter((e) => e.call === "read_note")).toHaveLength(0);
  }, 60_000);
});
