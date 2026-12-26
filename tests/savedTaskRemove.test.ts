/**
 * A saved task can be removed from Mission Control (a button on its row, armed by a first click)
 * and from the CLI (`astra workflow remove <id>`). Removal deletes the workflow; it does not
 * revoke it.
 *
 * The real daemon and workflow runtime, Mission Control's real IPC handlers (Electron's
 * `ipcMain` is the only stand-in) and the real CLI over the daemon's IPC.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { getDefaultWorkspaceWorkflowRuntime } from "../src/core/agentQueue.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { must, saveWorkflow, startWorkflowDaemon } from "./helpers/workflowDaemonRig.ts";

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
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

const STEPS = [{ id: "s1", tool: "read_file", args: { path: "a.txt" } }];

async function missionAction(
  rig: Awaited<ReturnType<typeof startWorkflowDaemon>>,
  workflows: () => unknown,
): Promise<(id: string, action: string) => Promise<{ ok: boolean; message: string }>> {
  const { createMissionControlIpc } = await import("../src/main/missionControlIpc.ts");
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
    workflows: workflows as never,
    isAuthorizedSender: () => true,
  }).registerIpc();
  const action = must(ipcHandlers.get("mc:mission-action"), "mc:mission-action");
  return (id, act) =>
    action({ sender: { id: 1 } }, id, act) as Promise<{ ok: boolean; message: string }>;
}

describe("Mission Control's workflow:remove", () => {
  it("removes a saved workflow, then says there is none", async () => {
    const rig = await startWorkflowDaemon(cleanups, { onAskUserStep: async () => true });
    const wf = await saveWorkflow(rig.recorder, "Tidy", STEPS);
    const runtime = must(getDefaultWorkspaceWorkflowRuntime(), "workflow runtime");
    const act = await missionAction(rig, () => runtime.workflows);

    expect(await act(wf.id, "workflow:remove")).toMatchObject({
      ok: true,
      message: "Removed.",
    });
    expect(await rig.recorder.load(wf.id)).toBeNull();
    expect(await act(wf.id, "workflow:remove")).toMatchObject({
      ok: false,
      message: "This saved task is not there any more.",
    });
  });

  it("answers that removal is unavailable when the runtime cannot remove, without throwing", async () => {
    const rig = await startWorkflowDaemon(cleanups, { onAskUserStep: async () => true });
    const act = await missionAction(rig, () => ({
      list: async () => [],
      run: async () => ({ ok: true }),
    }));
    const res = await act("wf-x", "workflow:remove");
    expect(res.ok).toBe(false);
    expect(res.message).toBe("Her saved tasks can't be reached right now.");
  });
});

describe("astra workflow remove", () => {
  it("removes by id (exit 0), then reports there is none (exit 1)", async () => {
    const rig = await startWorkflowDaemon(
      cleanups,
      { onAskUserStep: async () => true },
      { ipc: true },
    );
    const wf = await saveWorkflow(rig.recorder, "Tidy", STEPS);
    const run = async (args: string[]): Promise<{ code: number; out: string }> => {
      let out = "";
      const code = await runCli(args, {
        stdout: { write: (s: string) => void (out += s) },
        stderr: { write: () => undefined },
        createClient: () =>
          new DaemonIpcClient({ socketPath: rig.socketPath, tokenFile: rig.tokenFile }),
      });
      return { code, out };
    };
    const first = await run(["workflow", "remove", wf.id]);
    expect(first.code).toBe(0);
    expect(first.out).toContain(`Removed workflow ${wf.id}.`);
    expect(await rig.recorder.load(wf.id)).toBeNull();
    const second = await run(["workflow", "remove", wf.id]);
    expect(second.code).toBe(1);
    expect(second.out).toContain(`No workflow ${wf.id}.`);
  }, testLimit(30_000));
});

/** The slice of a button these tests use; the renderer's DOM types are not in the test config. */
interface TestButton {
  textContent: string | null;
  className: string;
  disabled: boolean;
  click(): void;
}
type Handlers = {
  onRun(id: string): Promise<void>;
  onRemove?(id: string): Promise<void>;
  onExport(id: string): Promise<void>;
};
type Panel = (container: unknown, workflows: unknown[], handlers: Handlers) => void;

async function renderPanel(
  onRemove: (id: string) => Promise<void>,
): Promise<{ button: (label: string) => TestButton | undefined; labels: () => string[] }> {
  const { Window } = await import("happy-dom");
  const win = new Window();
  const holder = globalThis as { document?: unknown };
  const previous = holder.document;
  holder.document = win.document;
  cleanups.push(async () => {
    holder.document = previous;
    await win.happyDOM.close();
  });
  const panelPath = "../src/renderer/src/mission-control/workflows.ts";
  const { renderWorkflowsPanel } = (await import(panelPath)) as { renderWorkflowsPanel: Panel };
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
    { onRun: async () => undefined, onRemove, onExport: async () => undefined },
  );
  const buttons = () => [...container.querySelectorAll("button")] as TestButton[];
  return {
    button: (label) => buttons().find((b) => b.textContent === label),
    labels: () => buttons().map((b) => b.textContent ?? ""),
  };
}

describe("the Remove button on a workflow row", () => {
  it("arms on the first click and removes on the second, within 4 seconds", async () => {
    const calls: string[] = [];
    const panel = await renderPanel(async (id) => void calls.push(id));
    // After the window exists, so closing it later does not wait on a fake clock.
    vi.useFakeTimers();
    const remove = must(panel.button("Remove"), "Remove");
    expect(remove.className).toContain("btn-danger");
    remove.click();
    expect(calls).toEqual([]);
    expect(remove.textContent).toBe("Remove? Click again");
    vi.advanceTimersByTime(3900);
    remove.click();
    expect(calls).toEqual(["wf-1"]);
    expect(remove.disabled).toBe(true);
  });

  it("disarms after 4 seconds, so one more click does not remove", async () => {
    const calls: string[] = [];
    const panel = await renderPanel(async (id) => void calls.push(id));
    // After the window exists, so closing it later does not wait on a fake clock.
    vi.useFakeTimers();
    const remove = must(panel.button("Remove"), "Remove");
    remove.click();
    vi.advanceTimersByTime(4100);
    expect(remove.textContent).toBe("Remove");
    remove.click();
    expect(calls).toEqual([]);
    expect(remove.textContent).toBe("Remove? Click again");
  });
});
