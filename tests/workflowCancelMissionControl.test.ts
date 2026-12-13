/**
 * Mission Control's Run Script can be stopped: its Stop button sends `workflow:cancel`, which
 * stops the step running (an MCP call is given up) and every step after it.
 *
 * The real daemon and its workflow runtime, a real stdio MCP server, and Mission Control's
 * real IPC handlers (Electron's `ipcMain` is the only stand-in).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDefaultWorkspaceWorkflowRuntime } from "../src/core/agentQueue.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import type { WorkflowExecutionResult } from "../src/core/workflowRunner.ts";
import {
  connectMcp,
  must,
  saveWorkflow,
  startNotesMcpServer,
  startWorkflowDaemon,
} from "./helpers/workflowDaemonRig.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("Mission Control's Stop for a workflow run", () => {
  it("stops the running MCP step and every step after it", async () => {
    const rig = await startWorkflowDaemon(cleanups, { onAskUserStep: async () => true });
    const server = await startNotesMcpServer(cleanups, { readOnlyAutoAllow: true });
    await connectMcp(rig.daemon, server);
    const marker = join(rig.workspaceDir, "after.txt");
    const wf = await saveWorkflow(rig.recorder, "Slow then write", [
      { id: "slow", tier: "connector_mcp", tool: "mcp:notes.slow_note", args: { title: "x" } },
      { id: "write", tool: "write_file", args: { path: marker, content: "ran" } },
    ]);

    const { createMissionControlIpc } = await import("../src/main/missionControlIpc.ts");
    const runtime = must(getDefaultWorkspaceWorkflowRuntime(), "workflow runtime");
    createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: rig.daemon.getConfigStore(),
      dataDir: () => rig.dataDir,
      workspaceDir: rig.workspaceDir,
      board: () => null,
      approvalDesk: () => null,
      memoryStore: () => null,
      episodic: () => null,
      orders: () => null,
      skills: () => null,
      traces: new TraceKeeper(5),
      recall: () => null,
      brain: () => null,
      workflows: () => runtime.workflows,
      isAuthorizedSender: () => true,
    }).registerIpc();
    const action = must(ipcHandlers.get("mc:mission-action"), "mc:mission-action");
    const event = { sender: { id: 1 } };

    // Run Script, then Stop while the MCP call is waiting.
    const running = action(event, wf.id, "workflow:run") as Promise<{
      ok: boolean;
      result?: WorkflowExecutionResult;
    }>;
    let callId: number | undefined;
    const deadline = Date.now() + 10_000;
    while (callId === undefined && Date.now() < deadline) {
      callId = (await server.log()).find((e) => e.call === "slow_note")?.id;
      if (callId === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(callId).toBeDefined();
    const stopped = (await action(event, wf.id, "workflow:cancel")) as {
      ok: boolean;
      message: string;
    };
    expect(stopped.ok, stopped.message).toBe(true);

    const res = await running;
    expect(res.ok).toBe(false);
    expect(res.result?.cancelled).toBe(true);
    expect(res.result?.stepResults.map((s) => s.stepId)).toEqual(["slow"]);
    expect(existsSync(marker)).toBe(false);
    while (!(await server.log()).some((e) => e.cancelled === callId)) {
      if (Date.now() > deadline) throw new Error("The server never heard the cancel.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    // With nothing running, Stop says so.
    const idle = (await action(event, wf.id, "workflow:cancel")) as { ok: boolean };
    expect(idle.ok).toBe(false);
  }, testLimit(30_000));

  it("the panel's Stop button is live only while a run started there is going", async () => {
    const { Window } = await import("happy-dom");
    const win = new Window();
    const holder = globalThis as { document?: unknown };
    const previous = holder.document;
    holder.document = win.document;
    cleanups.push(async () => {
      holder.document = previous;
      await win.happyDOM.close();
    });
    // Through a path in a variable, as the other panel tests do: the renderer is typed for the
    // browser, not for these tests.
    const panelPath = "../src/renderer/src/mission-control/workflows.ts";
    const { renderWorkflowsPanel } = (await import(panelPath)) as {
      renderWorkflowsPanel: (
        container: unknown,
        workflows: unknown[],
        handlers: {
          onRun(id: string): Promise<void>;
          onCancel?(id: string): Promise<void>;
          onExport(id: string): Promise<void>;
        },
      ) => void;
    };
    const calls: string[] = [];
    let finishRun: () => void = () => undefined;
    const container = win.document.createElement("div");
    renderWorkflowsPanel(
      container,
      [
        {
          id: "wf-1",
          slug: "wf-1",
          name: "Flow",
          version: 1,
          status: "active",
          mode: "agent_run",
          stepCount: 2,
          updatedAt: "2026-12-05T00:00:00.000Z",
        },
      ],
      {
        onRun: (id) => {
          calls.push(`run:${id}`);
          return new Promise<void>((resolve) => {
            finishRun = resolve;
          });
        },
        onCancel: async (id) => {
          calls.push(`cancel:${id}`);
        },
        onExport: async () => undefined,
      },
    );
    const button = (label: string) =>
      must(
        [...container.querySelectorAll("button")].find((b) => b.textContent === label),
        label,
      );
    const run = button("Run Script");
    const stop = button("Stop");
    expect(stop.disabled).toBe(true);
    run.click();
    expect(stop.disabled).toBe(false);
    stop.click();
    expect(calls).toEqual(["run:wf-1", "cancel:wf-1"]);
    expect(stop.disabled).toBe(true);
    finishRun();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(run.disabled).toBe(false);
    expect(stop.disabled).toBe(true);
  });
});
