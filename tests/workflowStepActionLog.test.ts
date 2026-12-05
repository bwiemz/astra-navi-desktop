/**
 * Every MCP and plugin step of a workflow, run directly or as a queued job, is written to her
 * action record like her other tools' calls: which server or plugin and which tool (not the
 * arguments' values), whether the user was asked, and how it ended: done, declined, refused
 * or cancelled. The record's keyed chain still checks out, also after a restart.
 *
 * The real daemon (sealed her.db), runner, queue and step executor; a real stdio MCP server
 * (a child process); and, where bwrap works, a test-signed plugin in the real sandbox.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionEntry } from "../src/core/actionLog.ts";
import type { AgentJob } from "../src/core/agentQueue.ts";
import type { WorkflowExecutionResult } from "../src/core/workflowRunner.ts";
import { registerWorkspaceWorkflowSubsystem } from "../src/core/workflowRunner.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { requireBwrap } from "./helpers/bwrap.ts";
import { makeTestPluginKeys, writeTestPlugin } from "./helpers/pluginFixture.ts";
import {
  connectMcp,
  must,
  RPC_CTX,
  saveWorkflow,
  startNotesMcpServer,
  startWorkflowDaemon,
  type NotesMcpServer,
  type StepCard,
} from "./helpers/workflowDaemonRig.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

/** Made up; it must never be written to the record. */
const ARG_VALUE = "groceries-secret-arg-0001";

async function waitFor(what: string, check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function entriesFor(daemon: AstraDaemon, prefix: string): ActionEntry[] {
  return must(daemon.getActionLog(), "action log")
    .recent(200)
    .filter((e) => e.tool.startsWith(prefix));
}

async function slowCallSeen(server: NotesMcpServer, count: number): Promise<void> {
  await waitFor(
    "the slow call",
    async () => (await server.log()).filter((e) => e.call === "slow_note").length >= count,
  );
}

describe("MCP workflow steps in her action record", () => {
  it("records done, declined, refused and cancelled steps, never the arguments, and the chain checks out after a restart", async () => {
    const cards: StepCard[] = [];
    let answer: boolean | null = false;
    const rig = await startWorkflowDaemon(cleanups, {
      onAskUserStep: async (card) => {
        cards.push(card);
        return answer;
      },
    });
    const server = await startNotesMcpServer(cleanups, { readOnlyAutoAllow: true });
    await connectMcp(rig.daemon, server);
    await writeFile(join(rig.workspaceDir, "inbox.txt"), "Read the note.");
    const note = (id: string) => ({
      id,
      tier: "connector_mcp" as const,
      tool: "mcp:notes.read_note",
      args: { title: ARG_VALUE },
    });
    const run = rig.rpc("workflow.run");

    // 1. Allowed without a question: done, not asked.
    const plain = await saveWorkflow(rig.recorder, "Note", [note("note")]);
    expect(((await run({ workflowId: plain.id }, RPC_CTX)) as WorkflowExecutionResult).ok).toBe(
      true,
    );

    // 2. After outside text it is asked about; the user says no: declined, asked.
    const tainted = await saveWorkflow(rig.recorder, "Read then note", [
      { id: "read", tool: "read_file", args: { path: join(rig.workspaceDir, "inbox.txt") } },
      note("note"),
    ]);
    expect(((await run({ workflowId: tainted.id }, RPC_CTX)) as WorkflowExecutionResult).ok).toBe(
      false,
    );
    expect(cards).toHaveLength(1);

    // 3. Asked about with nobody to answer (no question can be shown): refused, not asked.
    answer = null;
    expect(((await run({ workflowId: tainted.id }, RPC_CTX)) as WorkflowExecutionResult).ok).toBe(
      false,
    );

    // 4. Cancelled while the server works on it: cancelled. The step after it is not run.
    const slow = await saveWorkflow(rig.recorder, "Slow", [
      {
        id: "slow",
        tier: "connector_mcp",
        tool: "mcp:notes.slow_note",
        args: { title: ARG_VALUE },
      },
      note("after"),
    ]);
    const running = run({ workflowId: slow.id, runId: "run-log-1" }, RPC_CTX);
    await slowCallSeen(server, 1);
    await rig.rpc("workflow.cancel")({ id: "run-log-1" }, RPC_CTX);
    expect(((await running) as WorkflowExecutionResult).cancelled).toBe(true);

    // 5. The same as a queued job, cancelled through the queue.
    await rig.rpc("queue.enqueue")(
      { id: "job-log-1", title: "Slow", workflowId: slow.id },
      RPC_CTX,
    );
    await slowCallSeen(server, 2);
    expect(((await rig.rpc("queue.cancel")({ id: "job-log-1" }, RPC_CTX)) as AgentJob).state).toBe(
      "cancelled",
    );
    await waitFor(
      "the queued step to be written down",
      () => entriesFor(rig.daemon, "mcp:notes.slow_note").length >= 2,
    );

    const mcp = entriesFor(rig.daemon, "mcp:").reverse();
    expect(mcp.map((e) => [e.tool, e.outcome, e.asked, e.by])).toEqual([
      ["mcp:notes.read_note", "done", false, "system"],
      ["mcp:notes.read_note", "declined", true, "system"],
      ["mcp:notes.read_note", "refused", false, "system"],
      ["mcp:notes.slow_note", "cancelled", false, "system"],
      ["mcp:notes.slow_note", "cancelled", false, "system"],
    ]);
    // Which server and tool, and the names of what it was given: not the values.
    for (const entry of mcp) {
      expect(entry.detail).toMatch(/MCP server notes/);
      expect(entry.detail).toContain("title");
      expect(entry.detail).not.toContain(ARG_VALUE);
    }
    const log = must(rig.daemon.getActionLog(), "action log");
    expect(log.verifyChain()).toMatchObject({ ok: true, reason: null });
    expect(log.query({ outcome: "cancelled" }).map((e) => e.tool)).toEqual([
      "mcp:notes.slow_note",
      "mcp:notes.slow_note",
    ]);

    // After a restart the record reads back the same, cancelled entries included.
    await rig.daemon.stop();
    const again = new AstraDaemon({
      dataDirOverride: rig.dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    registerWorkspaceWorkflowSubsystem(again);
    cleanups.push(() => again.stop());
    await again.start();
    const reread = must(again.getActionLog(), "action log");
    expect(
      reread
        .recent(200)
        .filter((e) => e.tool.startsWith("mcp:"))
        .reverse()
        .map((e) => e.outcome),
    ).toEqual(["done", "declined", "refused", "cancelled", "cancelled"]);
    expect(reread.verifyChain()).toMatchObject({ ok: true, reason: null });
  }, 60_000);
});

describe("plugin workflow steps in her action record", () => {
  it("records a done and a cancelled plugin step, and the chain checks out", async (ctx) => {
    await requireBwrap(ctx);
    const dir = await mkdtemp(join(tmpdir(), "astra-wf-log-plugin-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const pluginsDir = join(dir, "plugins");
    const keys = makeTestPluginKeys();
    await writeTestPlugin(pluginsDir, keys, {
      id: "napper",
      permissions: ["register_tool"],
      entrySource:
        "export default async (input) => { if (input.long === true) await new Promise((r) => setTimeout(r, 25000)); return { ok: true }; };\n",
      tools: [
        {
          name: "plugin:napper.nap",
          description: "Naps.",
          requiredScope: "register_tool",
          readOnly: true,
        },
      ],
    });
    const prev = process.env["ASTRA_NAVI_WORKSPACE"];
    process.env["ASTRA_NAVI_WORKSPACE"] = join(dir, "workspace");
    cleanups.push(async () => {
      if (prev === undefined) delete process.env["ASTRA_NAVI_WORKSPACE"];
      else process.env["ASTRA_NAVI_WORKSPACE"] = prev;
    });
    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      offlineProbe: async () => true,
      pluginSandboxOptions: { trustedPublicKeysPem: [keys.publicKey] },
    });
    registerWorkspaceWorkflowSubsystem(daemon);
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const rpc = (name: string) => must(daemon.getRegisteredRpcHandler(name), name);
    const shown = (await rpc("plugins.approve")({ pluginId: "napper" }, RPC_CTX)) as {
      fingerprint?: string;
    };
    await rpc("plugins.approve")({ pluginId: "napper", fingerprint: shown.fingerprint }, RPC_CTX);
    const recorder = must(daemon.getWorkflowRecorder(), "recorder");
    const quick = await saveWorkflow(recorder, "Quick nap", [
      { id: "nap", tool: "plugin:napper.nap", args: { long: false } },
    ]);
    const long = await saveWorkflow(recorder, "Long nap", [
      { id: "nap", tool: "plugin:napper.nap", args: { long: true } },
    ]);
    // A plugin step is asked about (it has no standing approval): a step approval given now.
    const preview = async (id: string) =>
      must(
        (
          (await rpc("workflow.preview")({ workflowId: id }, RPC_CTX)) as {
            steps: { approvalKey?: string }[];
          }
        ).steps[0]?.approvalKey,
        "approval key",
      );

    const ran = (await rpc("workflow.run")(
      { workflowId: quick.id, approvedStepIds: [await preview(quick.id)] },
      RPC_CTX,
    )) as WorkflowExecutionResult;
    expect(ran.ok, ran.reason).toBe(true);

    await rpc("queue.enqueue")(
      {
        id: "job-nap",
        title: "Long nap",
        workflowId: long.id,
        approvedStepIds: [await preview(long.id)],
      },
      RPC_CTX,
    );
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await rpc("queue.cancel")({ id: "job-nap" }, RPC_CTX);
    await waitFor(
      "the cancelled plugin step to be written down",
      () => entriesFor(daemon, "plugin:").length >= 2,
    );

    const plugin = entriesFor(daemon, "plugin:").reverse();
    expect(plugin.map((e) => [e.tool, e.outcome, e.asked])).toEqual([
      ["plugin:napper.nap", "done", true],
      ["plugin:napper.nap", "cancelled", true],
    ]);
    for (const entry of plugin) expect(entry.detail).toMatch(/plugin napper/);
    expect(must(daemon.getActionLog(), "action log").verifyChain()).toMatchObject({ ok: true });
  }, 60_000);
});
