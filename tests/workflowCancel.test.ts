/**
 * Cancelling a workflow run stops the step that is running, not only the steps after it. An
 * MCP step's call is given up (the server is told, with `notifications/cancelled`), a plugin
 * step's sandbox is killed, the step reports that it was cancelled, nothing after it runs,
 * and the run's result says it was cancelled.
 *
 * The real daemon, its IPC server and client, the queue, the runner and the step executor; a
 * real stdio MCP server (a child process) whose `slow_note` never answers; and, where bwrap
 * works, a test-signed plugin that sleeps in the real sandbox.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import type { AgentJob } from "../src/core/agentQueue.ts";
import type { WorkflowSpec, WorkflowStep } from "../src/core/workflowRecorder.ts";
import {
  createDaemonWorkflowStepExecutor,
  type WorkflowExecutionResult,
} from "../src/core/workflowRunner.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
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
  type WorkflowRig,
} from "./helpers/workflowDaemonRig.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function waitFor(what: string, check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The slow MCP step, then a step that writes a file: it must never run once cancelled. */
async function slowThenWrite(
  rig: WorkflowRig,
): Promise<{ wf: WorkflowSpec; marker: string; server: NotesMcpServer }> {
  const server = await startNotesMcpServer(cleanups, { readOnlyAutoAllow: true });
  await connectMcp(rig.daemon, server);
  const marker = join(rig.workspaceDir, "after.txt");
  const wf = await saveWorkflow(rig.recorder, "Slow then write", [
    { id: "slow", tier: "connector_mcp", tool: "mcp:notes.slow_note", args: { title: "x" } },
    { id: "write", tool: "write_file", args: { path: marker, content: "ran" } },
  ]);
  return { wf, marker, server };
}

/** Says yes to every question, and writes each down. */
function yesToAll(cards: StepCard[]) {
  return {
    onAskUserStep: async (card: StepCard) => {
      cards.push(card);
      return true;
    },
  };
}

async function slowCallId(server: NotesMcpServer): Promise<number> {
  let id: number | undefined;
  await waitFor("the slow call to reach the server", async () => {
    id = (await server.log()).find((e) => e.call === "slow_note")?.id;
    return id !== undefined;
  });
  return must(id, "slow call id");
}

describe("cancelling a workflow.run", () => {
  it("gives up the running MCP call, reports the step cancelled, and runs nothing after it", async () => {
    const cards: StepCard[] = [];
    const rig = await startWorkflowDaemon(cleanups, yesToAll(cards));
    const { wf, marker, server } = await slowThenWrite(rig);

    const started = Date.now();
    const running = rig.rpc("workflow.run")(
      { workflowId: wf.id, runId: "run-cancel-1" },
      RPC_CTX,
    ) as Promise<WorkflowExecutionResult & { runId?: string }>;
    const callId = await slowCallId(server);

    const cancelled = (await rig.rpc("workflow.cancel")({ id: "run-cancel-1" }, RPC_CTX)) as {
      cancelled: string[];
    };
    expect(cancelled.cancelled).toEqual(["run-cancel-1"]);

    const res = await running;
    // Well before the server's 15 s request time limit: the call was given up, not waited out.
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(res.ok).toBe(false);
    expect(res.cancelled).toBe(true);
    expect(res.runId).toBe("run-cancel-1");
    expect(res.stepResults).toHaveLength(1);
    expect(res.stepResults[0]).toMatchObject({ stepId: "slow", ok: false, cancelled: true });
    expect(res.stepResults[0]?.reason).toMatch(/Stopped: Cancelled/);
    // The server was told to stop working on that request.
    await waitFor("the server to hear the cancel", async () =>
      (await server.log()).some((e) => e.cancelled === callId),
    );
    // Nothing after it ran, and nothing was asked about it.
    expect(existsSync(marker)).toBe(false);
    expect(cards.filter((c) => c.title.includes('"write"'))).toEqual([]);

    // Cancelling again, or a run that is not there, cancels nothing.
    expect(await rig.rpc("workflow.cancel")({ id: "run-cancel-1" }, RPC_CTX)).toEqual({
      cancelled: [],
    });
  }, testLimit(30_000));

  it("is cancelled when its caller goes away (Ctrl-C on astra workflow run)", async () => {
    const cards: StepCard[] = [];
    const rig = await startWorkflowDaemon(cleanups, yesToAll(cards), { ipc: true });
    const { wf, marker, server } = await slowThenWrite(rig);
    const client = new DaemonIpcClient({ socketPath: rig.socketPath, tokenFile: rig.tokenFile });
    const running = client.call("workflow.run", { workflowId: wf.id }).catch(() => "closed");
    const callId = await slowCallId(server);

    // The CLI process ends: its connection closes with the call still waiting.
    await client.close();
    expect(await running).toBe("closed");

    await waitFor("the server to hear the cancel", async () =>
      (await server.log()).some((e) => e.cancelled === callId),
    );
    // And the step after it never runs.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(marker)).toBe(false);
  }, testLimit(30_000));

  it("astra workflow cancel <workflowId> stops a run started elsewhere", async () => {
    const cards: StepCard[] = [];
    const rig = await startWorkflowDaemon(cleanups, yesToAll(cards), { ipc: true });
    const { wf, marker, server } = await slowThenWrite(rig);
    const runner = new DaemonIpcClient({ socketPath: rig.socketPath, tokenFile: rig.tokenFile });
    cleanups.push(() => runner.close());
    const running = runner.call<WorkflowExecutionResult>("workflow.run", { workflowId: wf.id });
    const callId = await slowCallId(server);

    let out = "";
    const code = await runCli(["workflow", "cancel", wf.id], {
      stdout: { write: (s: string) => void (out += s) },
      stderr: { write: () => undefined },
      createClient: () =>
        new DaemonIpcClient({ socketPath: rig.socketPath, tokenFile: rig.tokenFile }),
    });
    expect(code).toBe(0);
    expect(out).toMatch(/^Cancelled: run-/);
    const res = await running;
    expect(res.cancelled).toBe(true);
    expect(res.stepResults.map((s) => s.stepId)).toEqual(["slow"]);
    await waitFor("the server to hear the cancel", async () =>
      (await server.log()).some((e) => e.cancelled === callId),
    );
    expect(existsSync(marker)).toBe(false);

    // Nothing left to cancel: says so, and exits non-zero.
    out = "";
    const again = await runCli(["workflow", "cancel", wf.id], {
      stdout: { write: (s: string) => void (out += s) },
      stderr: { write: () => undefined },
      createClient: () =>
        new DaemonIpcClient({ socketPath: rig.socketPath, tokenFile: rig.tokenFile }),
    });
    expect(again).toBe(1);
    expect(out).toMatch(/Nothing running/);
  }, testLimit(30_000));
});

describe("cancelling a queued workflow job", () => {
  it("gives up the running MCP call at once and runs nothing after it", async () => {
    const cards: StepCard[] = [];
    const rig = await startWorkflowDaemon(cleanups, yesToAll(cards));
    const { wf, marker, server } = await slowThenWrite(rig);

    await rig.rpc("queue.enqueue")({ id: "job-slow", title: "Slow", workflowId: wf.id }, RPC_CTX);
    const callId = await slowCallId(server);
    const job = (await rig.rpc("queue.cancel")({ id: "job-slow" }, RPC_CTX)) as AgentJob;
    expect(job.state).toBe("cancelled");

    await waitFor("the server to hear the cancel", async () =>
      (await server.log()).some((e) => e.cancelled === callId),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(marker)).toBe(false);
    const { jobs } = (await rig.rpc("queue.list")({}, RPC_CTX)) as { jobs: AgentJob[] };
    expect(jobs.find((j) => j.id === "job-slow")?.state).toBe("cancelled");
  }, testLimit(30_000));
});

describe("a plugin step, cancelled", () => {
  it("has its sandbox stopped and reports the step cancelled", async (ctx) => {
    await requireBwrap(ctx);
    const dir = await mkdtemp(join(tmpdir(), "astra-wf-cancel-plugin-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const pluginsDir = join(dir, "plugins");
    const keys = makeTestPluginKeys();
    await writeTestPlugin(pluginsDir, keys, {
      id: "sleepy",
      permissions: ["register_tool"],
      entrySource:
        "export default async () => { await new Promise((r) => setTimeout(r, 25000)); return { done: true }; };\n",
      tools: [
        {
          name: "plugin:sleepy.nap",
          description: "Takes a long time.",
          requiredScope: "register_tool",
          readOnly: true,
        },
      ],
    });
    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      pluginsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      offlineProbe: async () => true,
      pluginSandboxOptions: { trustedPublicKeysPem: [keys.publicKey] },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const approve = must(daemon.getRegisteredRpcHandler("plugins.approve"), "plugins.approve");
    const shown = (await approve({ pluginId: "sleepy" }, RPC_CTX)) as { fingerprint?: string };
    expect(
      (
        (await approve({ pluginId: "sleepy", fingerprint: shown.fingerprint }, RPC_CTX)) as {
          ok: boolean;
        }
      ).ok,
    ).toBe(true);

    const step = { id: "nap", tool: "plugin:sleepy.nap", args: {} } as unknown as WorkflowStep;
    const workflow = { id: "wf-nap", name: "Nap", steps: [step] } as unknown as WorkflowSpec;
    const controller = new AbortController();
    const started = Date.now();
    const running = createDaemonWorkflowStepExecutor(daemon)({
      workflow,
      step,
      renderedArgs: {},
      params: {},
      dryRun: false,
      policyContext: { workspace: daemon.getWorkspaceDir() },
      invocation: { tool: "plugin:sleepy.nap", input: {} },
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    controller.abort(new Error("Cancelled."));
    const res = await running.catch((error: unknown) => ({ ok: false, error: String(error) }));
    // Stopped at the cancel, well before the sandbox's own 5 s time limit.
    expect(Date.now() - started).toBeLessThan(4_500);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Stopped: Cancelled/);
  }, 60_000);
});
