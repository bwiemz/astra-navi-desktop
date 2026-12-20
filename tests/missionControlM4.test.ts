import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQueueManager } from "../src/core/agentQueue.ts";
import { ConfigStore } from "../src/core/config.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { registerWorkspaceWorkflowSubsystem, WorkflowRunner } from "../src/core/workflowRunner.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { MissionControlM4Snapshot } from "../src/main/missionControlIpc.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { testDoubleDriver } from "./helpers/workspaceTestDouble.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeElement {
  readonly tagName: string;
  className = "";
  textContent = "";
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  listeners = new Map<string, ((ev: unknown) => void)[]>();
  attributes = new Map<string, string>();
  src = "";
  alt = "";
  width = 0;
  tabIndex = -1;
  type = "";
  value = "";
  placeholder = "";
  min = "";
  max = "";
  disabled = false;
  hidden = false;
  style: Record<string, string> = {};

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get childElementCount(): number {
    return this.children.length;
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }

  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [...nodes];
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, val);
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: 640, height: 360 };
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.children) {
      out.push(...child.findAll(predicate));
    }
    return out;
  }
}

afterEach(async () => {
  ipcHandlers.clear();
  delete (globalThis as Record<string, unknown>)["document"];
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Mission Control M4 IPC & Dashboard Panels", () => {
  it("extends snapshot with agentQueue/workspaces/workflows and authorizes dedicated + multiplexed IPC handlers", async () => {
    const dir = await makeTempDir("astra-mc-m4-");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();

    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "ws"),
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    const agentQueue = new AgentQueueManager({ maxConcurrency: 2, workspaceManager: workspaces });
    const recorder = new WorkflowRecorder({ dataDir: dir });
    const runner = new WorkflowRunner({ dataDir: dir, workspaceDir: dir, recorder });

    await recorder.startRecording({ name: "MC Workflow" });
    await recorder.recordStep({ tier: "os_api", selector: "btn:Go", preCheck: { kind: "always_pass" } });
    const spec = await recorder.stopRecording();
    await recorder.save(spec);

    const ws = await workspaces.create({ name: "mc-ws" });
    const job = await agentQueue.enqueue({ title: "MC Agent", workspaceId: ws.id, priority: 3 });

    const {
      attachMissionControlRuntime,
      createMissionControlIpc,
    } = await import("../src/main/missionControlIpc.ts");

    attachMissionControlRuntime({
      workspaces,
      agentQueue,
      workflows: {
        list: async () =>
          (await recorder.list()).map((w) => ({
            id: w.id,
            slug: w.slug,
            name: w.name,
            version: w.version,
            status: w.status,
            mode: w.mode,
            stepCount: w.steps.length,
            updatedAt: w.updatedAt,
          })),
        run: (id, p) => runner.execute(id, p),
        diff: (id, a, b) => runner.diff(id, a, b),
        exportWorkflow: (id) => runner.exportWorkflow(id),
        importWorkflow: (raw) => runner.importWorkflow(raw),
      },
    });
    cleanups.push(async () => {
      attachMissionControlRuntime(null);
      await agentQueue.dispose();
      await workspaces.dispose();
    });

    const allowedSender = { id: 77 };
    const ctrl = createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: cfg,
      dataDir: () => dir,
      workspaceDir: dir,
      board: () => null,
      approvalDesk: () => null,
      memoryStore: () => null,
      episodic: () => null,
      orders: () => null,
      skills: () => null,
      traces: new TraceKeeper(5),
      recall: () => null,
      brain: () => null,
      isAuthorizedSender: (ev) => (ev as { sender?: { id?: number } }).sender?.id === 77,
    });
    ctrl.registerIpc();

    const snapFn = ipcHandlers.get("mc:snapshot");
    if (!snapFn) throw new Error("Expected mc:snapshot handler");
    const authEv = { sender: allowedSender };
    const badEv = { sender: { id: 999 } };

    expect(() => snapFn(badEv)).toThrow(/Unauthorized/i);
    // Synchronous call right away (even without waiting for async refresh) hydrates workflows
    const snap = snapFn(authEv) as MissionControlM4Snapshot;
    expect(snap.workspaces).toHaveLength(1);
    expect(snap.agentQueue).toHaveLength(1);
    expect(snap.workflows).toHaveLength(1);

    // Multiplexed mc:mission-action works via existing preload bridge
    const missionActionFn = ipcHandlers.get("mc:mission-action");
    if (!missionActionFn) throw new Error("Expected mc:mission-action handler");
    const takeRes = (await missionActionFn(authEv, ws.id, "workspace:takeover")) as { ok: boolean };
    expect(takeRes.ok).toBe(true);
    expect((await agentQueue.get(job.id))?.state).toBe("takeover");

    // Frame & input handlers
    const frameFn = ipcHandlers.get("mc:workspace-frame");
    if (!frameFn) throw new Error("Expected mc:workspace-frame handler");
    const frameRes = (await frameFn(authEv, ws.id)) as { ok: boolean; frame?: { base64: string } };
    expect(frameRes.ok).toBe(true);
    expect(frameRes.frame?.base64.length).toBeGreaterThan(10);

    const inputFn = ipcHandlers.get("mc:workspace-input");
    if (!inputFn) throw new Error("Expected mc:workspace-input handler");
    expect(await inputFn(authEv, ws.id, null)).toMatchObject({ ok: false });
    expect(await inputFn(authEv, ws.id, {})).toMatchObject({ ok: false });
    expect(await inputFn(authEv, ws.id, { kind: "invalid" })).toMatchObject({ ok: false });
    expect(await inputFn(authEv, ws.id, { kind: "pointer_click", x: 10, y: 20, source: "agent" })).toMatchObject({
      ok: false,
    });
    const inputRes = (await inputFn(authEv, ws.id, { kind: "pointer_click", x: 10, y: 20 })) as {
      ok: boolean;
    };
    expect(inputRes.ok).toBe(true);

    const handbackRes = (await missionActionFn(authEv, ws.id, "workspace:handback")) as { ok: boolean };
    expect(handbackRes.ok).toBe(true);
    expect((await agentQueue.get(job.id))?.state).toBe("running");

    // Multiplexed workflow action rejects unauthorized callers and executes authorized ones;
    // dead dedicated mc:{queue,workspace,workflow}-action channels are not registered.
    expect(ipcHandlers.get("mc:queue-action")).toBeUndefined();
    expect(ipcHandlers.get("mc:workspace-action")).toBeUndefined();
    expect(ipcHandlers.get("mc:workflow-action")).toBeUndefined();
    const badWf = (await missionActionFn(badEv, spec.id, "workflow:run")) as { ok: boolean };
    expect(badWf.ok).toBe(false);
    const runWf = (await missionActionFn(authEv, spec.id, "workflow:run")) as {
      ok: boolean;
      result?: { ok: boolean; llmCalls: number };
    };
    expect(runWf.ok).toBe(true);
    expect(runWf.result?.llmCalls).toBe(0);
  });

  it("renders Agent Queue, Virtual Workspaces (with PNG preview & takeover input), and Workflows DOM panels", async () => {
    (globalThis as Record<string, unknown>)["document"] = {
      createElement: (tag: string) => new FakeElement(tag),
    };

    const queueModPath = "../src/renderer/src/mission-control/agentQueue.ts";
    const wsModPath = "../src/renderer/src/mission-control/workspaces.ts";
    const wfModPath = "../src/renderer/src/mission-control/workflows.ts";
    const { renderAgentQueuePanel } = (await import(queueModPath)) as {
      renderAgentQueuePanel: (container: FakeElement, jobs: unknown[], handlers: unknown) => void;
    };
    const { renderWorkspacesPanel } = (await import(wsModPath)) as {
      renderWorkspacesPanel: (
        container: FakeElement,
        workspaces: unknown[],
        handlers: unknown,
        frames?: Record<string, unknown>,
      ) => void;
    };
    const { renderWorkflowsPanel } = (await import(wfModPath)) as {
      renderWorkflowsPanel: (container: FakeElement, workflows: unknown[], handlers: unknown) => void;
    };

    const queueRoot = new FakeElement("div");
    const pausedIds: string[] = [];
    renderAgentQueuePanel(
      queueRoot,
      [
        {
          id: "q1",
          title: "Index Repo",
          task: "Index Repo",
          priority: 5,
          state: "running",
          status: "running",
          createdAt: "2026-12-01T00:00:00Z",
          startedAt: "2026-12-01T00:00:01Z",
          finishedAt: null,
        },
      ],
      {
        onPause: async (id: string) => {
          pausedIds.push(id);
        },
        onResume: async () => undefined,
        onCancel: async () => undefined,
      },
    );
    const pauseBtn = queueRoot.findAll(
      (el) => el.tagName === "button" && el.textContent === "Pause",
    )[0];
    expect(pauseBtn).toBeDefined();
    pauseBtn?.listeners.get("click")?.forEach((fn) => fn({}));
    expect(pausedIds).toEqual(["q1"]);
    expect(queueRoot.findAll((el) => el.className === "card-title")[0]?.textContent).toBe(
      "Background jobs",
    );
    const formRoot = new FakeElement("div");
    renderAgentQueuePanel(formRoot, [], {
      onPause: async () => undefined,
      onResume: async () => undefined,
      onCancel: async () => undefined,
      onEnqueue: async () => undefined,
    });
    const jobInput = formRoot.findAll((el) => el.tagName === "input" && el.type === "text")[0];
    expect(jobInput?.placeholder).toBe("New background job...");
    expect(jobInput?.attributes.get("aria-label")).toBe("New background job title");
    expect(formRoot.findAll((el) => el.tagName === "button")[0]?.textContent).toBe("Add job");
    expect(
      formRoot.findAll((el) => el.attributes.get("aria-label") === "Job priority"),
    ).toHaveLength(1);

    const wsRoot = new FakeElement("div");
    const sentInputs: unknown[] = [];
    renderWorkspacesPanel(
      wsRoot,
      [
        {
          id: "ws-1",
          name: "Agent Desktop",
          backend: "kwin-xwayland",
          status: "running",
          state: "user_takeover",
          control: "user_control",
          display: ":72",
          width: 800,
          height: 600,
          updatedAt: "2026-12-01T00:00:00Z",
        },
      ],
      {
        onWatch: async () => undefined,
        onTakeover: async () => undefined,
        onHandback: async () => undefined,
        onStop: async () => undefined,
        onSendInput: async (_id: string, ev: unknown) => {
          sentInputs.push(ev);
        },
      },
      {
        "ws-1": {
          mimeType: "image/png",
          base64: "iVBORw0KGgo=",
          width: 800,
          height: 600,
          capturedAt: "2026-12-01T00:00:00Z",
        },
      },
    );
    const imgEl = wsRoot.findAll((el) => el.tagName === "img")[0];
    expect(imgEl?.src).toBe("data:image/png;base64,iVBORw0KGgo=");
    imgEl?.listeners.get("click")?.forEach((fn) => fn({ clientX: 320, clientY: 180 }));
    expect(sentInputs).toHaveLength(1);

    const wfRoot = new FakeElement("div");
    const runIds: string[] = [];
    renderWorkflowsPanel(
      wfRoot,
      [
        {
          id: "wf-1",
          slug: "export-pdf",
          name: "Export PDF",
          version: 2,
          status: "active",
          mode: "demonstration",
          stepCount: 3,
          updatedAt: "2026-12-01T00:00:00Z",
        },
      ],
      {
        onRun: async (id: string) => {
          runIds.push(id);
        },
        onDiff: async () => "@@ -1 +1 @@\n-old\n+new",
        onExport: async () => undefined,
      },
    );
    const runBtn = wfRoot.findAll(
      (el) => el.tagName === "button" && el.textContent === "Run Script",
    )[0];
    runBtn?.listeners.get("click")?.forEach((fn) => fn({}));
    expect(runIds).toEqual(["wf-1"]);
  });

  it("hydrates M4 panels from window.workbench.missionControl and dispatches multiplexed actions once without double-dispatch", async () => {
    (globalThis as Record<string, unknown>)["document"] = {
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    };

    const actMissionSpy = vi.fn(async () => ({ ok: true, message: "ok" }));
    const onActionCalls: { id: string; action: string }[] = [];
    (globalThis as Record<string, unknown>)["window"] = {
      workbench: {
        missionControl: {
          getSnapshot: async () => ({
            agentQueue: [
              {
                id: "q-wb",
                title: "Workbench Job",
                task: "Workbench Job",
                priority: 1,
                state: "running",
                status: "running",
                createdAt: "2026-12-01T00:00:00Z",
                startedAt: "2026-12-01T00:00:01Z",
                finishedAt: null,
              },
            ],
            workspaces: [
              {
                id: "ws-wb",
                name: "Workbench WS",
                backend: "xvfb",
                status: "ready",
                state: "running_isolated",
                control: "agent_control",
                width: 800,
                height: 600,
                updatedAt: "2026-12-01T00:00:00Z",
              },
            ],
            workflows: [
              {
                id: "wf-wb",
                slug: "wb-flow",
                name: "Workbench Flow",
                version: 1,
                status: "active",
                mode: "agent_run",
                stepCount: 1,
                updatedAt: "2026-12-01T00:00:00Z",
              },
            ],
          }),
          actMission: actMissionSpy,
        },
      },
    };
    cleanups.push(async () => {
      delete (globalThis as Record<string, unknown>)["window"];
    });

    const missionsModPath = "../src/renderer/src/mission-control/missions.ts";
    const { renderMissionsPanel } = (await import(missionsModPath)) as {
      renderMissionsPanel: (
        container: FakeElement,
        missions: unknown[],
        onAction: (id: string, action: string) => Promise<void>,
      ) => void;
    };
    const root = new FakeElement("div");
    renderMissionsPanel(
      root,
      [],
      async (id, action) => {
        onActionCalls.push({ id, action });
      },
    );
    await new Promise((r) => setTimeout(r, 20));

    const pauseBtn = root.findAll((el) => el.tagName === "button" && el.textContent === "Pause")[0];
    const runBtn = root.findAll((el) => el.tagName === "button" && el.textContent === "Run Script")[0];
    expect(pauseBtn).toBeDefined();
    expect(runBtn).toBeDefined();

    pauseBtn?.listeners.get("click")?.forEach((fn) => fn({}));
    runBtn?.listeners.get("click")?.forEach((fn) => fn({}));
    await new Promise((r) => setTimeout(r, 20));

    expect(onActionCalls).toEqual([
      { id: "q-wb", action: "queue:pause" },
      { id: "wf-wb", action: "workflow:run" },
    ]);
    // Must not double-dispatch to actMission when onAction callback is supplied
    expect(actMissionSpy).not.toHaveBeenCalled();
  });

  it("propagates workflow run ok:false, supports ratify + export result + queue:enqueue priority, and renders Ratify for proposed workflows (F17a)", async () => {
    const dir = await makeTempDir("astra-mc-f17a-");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();

    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "ws"),
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    const agentQueue = new AgentQueueManager({ maxConcurrency: 2, workspaceManager: workspaces });
    const recorder = new WorkflowRecorder({ dataDir: dir });
    const runner = new WorkflowRunner({ dataDir: dir, workspaceDir: dir, recorder });

    await recorder.startRecording({ name: "MC Proposed Flow" });
    await recorder.recordStep({ tier: "os_api", selector: "btn:Go", preCheck: { kind: "always_pass" } });
    const activeSpec = await recorder.stopRecording();
    const proposedId = "wf-mc-proposed";
    await recorder.save({
      ...activeSpec,
      id: proposedId,
      slug: "mc-proposed",
      status: "proposed",
      imported: true,
      untrusted: true,
      ratifiedAt: null,
    });

    const {
      attachMissionControlRuntime,
      createMissionControlIpc,
    } = await import("../src/main/missionControlIpc.ts");

    attachMissionControlRuntime({
      workspaces,
      agentQueue,
      workflows: {
        list: async () =>
          (await recorder.list()).map((w) => ({
            id: w.id,
            slug: w.slug,
            name: w.name,
            version: w.version,
            status: w.status,
            mode: w.mode,
            stepCount: w.steps.length,
            updatedAt: w.updatedAt,
          })),
        run: (id, p, opts) => runner.execute(id, p, opts),
        ratifyWorkflow: (id) => runner.ratifyWorkflow(id),
        diff: (id, a, b) => runner.diff(id, a, b),
        exportWorkflow: (id) => runner.exportWorkflow(id),
        importWorkflow: (raw) => runner.importWorkflow(raw),
      },
    });
    cleanups.push(async () => {
      attachMissionControlRuntime(null);
      await agentQueue.dispose();
      await workspaces.dispose();
    });

    const ctrl = createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: cfg,
      dataDir: () => dir,
      workspaceDir: dir,
      board: () => null,
      approvalDesk: () => null,
      memoryStore: () => null,
      episodic: () => null,
      orders: () => null,
      skills: () => null,
      traces: new TraceKeeper(5),
      recall: () => null,
      brain: () => null,
      isAuthorizedSender: (ev) => (ev as { sender?: { id?: number } }).sender?.id === 88,
    });
    ctrl.registerIpc();

    await recorder.startRecording({ name: "MC Denied Flow" });
    await recorder.recordStep({
      tier: "os_api",
      tool: "run_command",
      command: "echo denied",
      args: { command: "echo denied" },
      capability: "run_commands",
    });
    const deniedSpec = await recorder.stopRecording();
    await recorder.save(deniedSpec);

    const authEv = { sender: { id: 88 } };
    const missionActionFn = ipcHandlers.get("mc:mission-action");
    if (!missionActionFn) throw new Error("Expected MC action handler");

    // Proposed workflow run fails cleanly
    const unratifiedRun = (await missionActionFn(authEv, proposedId, "workflow:run")) as {
      ok: boolean;
      message?: string;
    };
    expect(unratifiedRun.ok).toBe(false);
    expect(unratifiedRun.message).toMatch(/proposed/i);

    // Active workflow whose runner.execute returns { ok: false } propagates ok: false (never masks inner failure)
    const deniedRun = (await missionActionFn(authEv, deniedSpec.id, "workflow:run")) as {
      ok: boolean;
      result?: { ok: boolean };
    };
    expect(deniedRun.ok).toBe(false);
    expect(deniedRun.result?.ok).toBe(false);

    // workflow:export returns bundle string in result
    const exported = (await missionActionFn(authEv, proposedId, "workflow:export")) as {
      ok: boolean;
      result?: string;
    };
    expect(exported.ok).toBe(true);
    expect(typeof exported.result).toBe("string");
    expect(exported.result).toContain(proposedId);

    // ratify promotes workflow so subsequent run with approvedStepIds succeeds
    const ratified = (await missionActionFn(authEv, proposedId, "workflow:ratify")) as {
      ok: boolean;
      result?: { status: string; untrusted: boolean };
    };
    expect(ratified.ok).toBe(true);
    expect(ratified.result?.status).toBe("active");
    expect(ratified.result?.untrusted).toBe(false);

    // queue:enqueue:<priority> preserves numeric priority
    const enqRes = (await missionActionFn(authEv, "q-prio-1", "queue:enqueue:7")) as {
      ok: boolean;
    };
    expect(enqRes.ok).toBe(true);
    const jobs = await agentQueue.list();
    expect(jobs.find((j) => j.id === "q-prio-1")?.priority).toBe(7);

    // workflows.ts renders "Ratify" button when status === "proposed"
    (globalThis as Record<string, unknown>)["document"] = {
      createElement: (tag: string) => new FakeElement(tag),
    };
    const wfModPath = "../src/renderer/src/mission-control/workflows.ts";
    const { renderWorkflowsPanel } = (await import(wfModPath)) as {
      renderWorkflowsPanel: (
        container: FakeElement,
        workflows: unknown[],
        actions: {
          onRun: (id: string) => Promise<void>;
          onRatify?: (id: string) => Promise<void>;
          onDiff: (id: string) => Promise<string>;
          onExport: (id: string) => Promise<void>;
        },
      ) => void;
    };
    const wfRoot = new FakeElement("div");
    const ratifiedIds: string[] = [];
    renderWorkflowsPanel(
      wfRoot,
      [
        {
          id: "wf-prop-ui",
          slug: "prop-ui",
          name: "Proposed UI Flow",
          version: 1,
          status: "proposed",
          mode: "agent_run",
          stepCount: 1,
          updatedAt: "2026-12-01T00:00:00Z",
        },
      ],
      {
        onRun: async () => undefined,
        onRatify: async (id: string) => {
          ratifiedIds.push(id);
        },
        onDiff: async () => "",
        onExport: async () => undefined,
      },
    );
    const ratifyBtn = wfRoot.findAll(
      (el) => el.tagName === "button" && el.textContent === "Ratify",
    )[0];
    expect(ratifyBtn).toBeDefined();
    ratifyBtn?.listeners.get("click")?.forEach((fn) => fn({}));
    expect(ratifiedIds).toEqual(["wf-prop-ui"]);
  });

  it("routes mc:mission-action queue:enqueue/cancel to the queue manager without exposing removed mc:queue-action (F17a)", async () => {
    const dir = await makeTempDir("astra-mc-queue-task-");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();

    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "ws"),
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    const agentQueue = new AgentQueueManager({ maxConcurrency: 2, workspaceManager: workspaces });

    const {
      attachMissionControlRuntime,
      createMissionControlIpc,
    } = await import("../src/main/missionControlIpc.ts");

    attachMissionControlRuntime({
      workspaces,
      agentQueue,
      workflows: null,
      runTask: null,
    });
    cleanups.push(async () => {
      attachMissionControlRuntime(null);
      await agentQueue.dispose();
      await workspaces.dispose();
    });

    const ctrl = createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: cfg,
      dataDir: () => dir,
      workspaceDir: dir,
      board: () => null,
      approvalDesk: () => null,
      memoryStore: () => null,
      episodic: () => null,
      orders: () => null,
      skills: () => null,
      traces: new TraceKeeper(5),
      recall: () => null,
      brain: () => null,
      isAuthorizedSender: (ev) => (ev as { sender?: { id?: number } }).sender?.id === 99,
    });
    ctrl.registerIpc();

    expect(ipcHandlers.get("mc:queue-action")).toBeUndefined();
    const missionActionFn = ipcHandlers.get("mc:mission-action");
    if (!missionActionFn) throw new Error("Expected mc:mission-action handler");
    const authEv = { sender: { id: 99 } };

    const enqRes = (await missionActionFn(authEv, "q-mc-ok", "queue:enqueue:3")) as {
      ok: boolean;
      result?: { id: string; priority: number };
    };
    expect(enqRes.ok).toBe(true);
    expect(enqRes.result?.id).toBe("q-mc-ok");
    expect(enqRes.result?.priority).toBe(3);
    expect(await agentQueue.get("q-mc-ok")).toBeDefined();

    const cancelRes = (await missionActionFn(authEv, "q-mc-ok", "queue:cancel")) as {
      ok: boolean;
    };
    expect(cancelRes.ok).toBe(true);
    expect((await agentQueue.get("q-mc-ok"))?.state).toBe("cancelled");

    // Failing closed when agent queue is detached
    attachMissionControlRuntime(null);
    const unavailableRes = (await missionActionFn(authEv, "q-mc-none", "queue:enqueue")) as {
      ok: boolean;
      message: string;
    };
    expect(unavailableRes.ok).toBe(false);
    expect(unavailableRes.message).toMatch(/unavailable/i);
  });

  it("reaches the running daemon's queue, task runner and workflows when the app hands it none of its own (F17a)", async () => {
    const root = await makeTempDir("astra-mc-daemon-");
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const prevWorkspace = process.env["ASTRA_NAVI_WORKSPACE"];
    process.env["ASTRA_NAVI_WORKSPACE"] = workspaceDir;
    cleanups.push(async () => {
      if (prevWorkspace === undefined) Reflect.deleteProperty(process.env, "ASTRA_NAVI_WORKSPACE");
      else process.env["ASTRA_NAVI_WORKSPACE"] = prevWorkspace;
    });
    const { attachMissionControlRuntime, createMissionControlIpc } =
      await import("../src/main/missionControlIpc.ts");
    attachMissionControlRuntime(null);

    // The daemon as the app starts it: it wires its own queue and workflow runner.
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      encryptionPassphrase: "mc-daemon-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    // Her local model, scripted: a queued task's turn answers "LOCAL-REPLY done.".
    useScriptedLocalModel(daemon, () => []);
    const queue = daemon.getAgentQueue();
    const recorder = daemon.getWorkflowRecorder();
    if (!queue || !recorder) throw new Error("Expected the daemon's queue and recorder");

    // Mission Control built with the deps the app gives it (src/main/index.ts): no queue,
    // task runner or workflows of its own.
    const ctrl = createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: daemon.getConfigStore(),
      dataDir: () => dataDir,
      workspaceDir,
      board: () => daemon.getMissionBoard(),
      approvalDesk: () => daemon.getApprovalDesk(),
      memoryStore: () => daemon.getMemoryStore(),
      episodic: () => daemon.getEpisodicGraph(),
      orders: () => daemon.getStandingOrders(),
      skills: () => daemon.getCompiledSkills(),
      traces: daemon.traces,
      recall: () => daemon.getRecall(),
      brain: () => daemon.getBrain(),
      isAuthorizedSender: (ev) => (ev as { sender?: { id?: number } }).sender?.id === 7,
    });
    ctrl.registerIpc();
    const missionAction = ipcHandlers.get("mc:mission-action");
    const snapshot = ipcHandlers.get("mc:snapshot");
    if (!missionAction || !snapshot) throw new Error("Expected Mission Control handlers");
    const ev = { sender: { id: 7 } };
    const settled = async (id: string, state: string) =>
      vi.waitFor(async () => expect((await queue.get(id))?.state).toBe(state), {
        timeout: 8_000,
      });

    // Mission Control can enqueue and cancel jobs directly on the daemon's queue via mc:mission-action.
    const enqRes = (await missionAction(ev, "mc-q-job", "queue:enqueue")) as { ok: boolean };
    expect(enqRes.ok).toBe(true);
    expect(await queue.get("mc-q-job")).toBeDefined();

    // A saved workflow runs on the daemon's runner via Mission Control: its step really ran.
    const marks = join(workspaceDir, "marks.txt");
    const m = JSON.stringify(marks);
    const save = async (name: string, steps: { id: string; command: string }[]) => {
      await recorder.startRecording({ name });
      for (const s of steps) {
        await recorder.recordStep({
          id: s.id,
          tier: "os_api",
          tool: "run_command",
          args: { command: s.command },
        });
      }
      const spec = await recorder.stopRecording();
      await recorder.save(spec);
      return spec;
    };
    const quick = await save("Mark", [{ id: "mark", command: `printf x >> ${m}` }]);
    const unapprovedRun = (await missionAction(ev, quick.id, "workflow:run")) as {
      ok: boolean;
      result?: { ok?: boolean };
    };
    expect(unapprovedRun.ok).toBe(false);

    // Executing with explicit step approval on the daemon's runner writes the mark.
    const runner = daemon.getWorkflowRunner();
    if (!runner) throw new Error("Expected the daemon's workflow runner");
    const wfRun = await runner.execute(quick.id, {}, { approveStep: async () => true });
    expect(wfRun.ok, wfRun.reason).toBe(true);
    expect(await readFile(marks, "utf8")).toBe("x");

    // Cancel from Mission Control stops the daemon's running queue job inside its step.
    const slow = await save("Slow", [{ id: "slow", command: `sleep 1.2; printf y >> ${m}` }]);
    await queue.enqueue({
      id: "mc-slow",
      title: "Slow",
      workflowId: slow.id,
      run: async ({ signal, noteOutsideText }) => {
        const res = await runner.execute(
          slow.id,
          {},
          { approveStep: async () => true, signal, onOutsideText: noteOutsideText },
        );
        if (!res.ok) throw new Error(res.reason ?? "workflow failed");
        return res;
      },
    });
    await settled("mc-slow", "running");
    await new Promise((r) => setTimeout(r, 200));
    const cancelRes = (await missionAction(ev, "mc-slow", "queue:cancel")) as {
      ok: boolean;
    };
    expect(cancelRes.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 1_800));
    expect(await readFile(marks, "utf8")).toBe("x");
    expect((await queue.get("mc-slow"))?.state).toBe("cancelled");

    // And its dashboard shows those same jobs.
    const snap = (await snapshot(ev)) as MissionControlM4Snapshot;
    expect(snap.agentQueue.map((j) => [j.id, j.state])).toEqual(
      expect.arrayContaining([
        ["mc-q-job", expect.any(String)],
        ["mc-slow", "cancelled"],
      ]),
    );
  }, testLimit(30_000));

  it("drives the daemon's own isolated workspaces from Mission Control: watch, takeover with input, handback, stop", async () => {
    const root = await makeTempDir("astra-mc-ws-");
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const { attachMissionControlRuntime, createMissionControlIpc } =
      await import("../src/main/missionControlIpc.ts");
    // Nothing is attached by hand: the app never calls attachMissionControlRuntime.
    attachMissionControlRuntime(null);

    // The daemon's workspace subsystem, with the tests' stand-in for the display behind it:
    // what is driven here is Mission Control reaching the daemon's manager and its states.
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      encryptionPassphrase: "mc-ws-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    registerWorkspaceWorkflowSubsystem(daemon, {
      workspaces: new IsolatedWorkspaceManager({
        runtimeDir: join(root, "ws"),
        workspaceDir,
        dataDir,
        driver: testDoubleDriver(),
      }),
    });
    await daemon.start();
    const manager = daemon.getWorkspaceManager();
    if (!manager) throw new Error("Expected the daemon's workspace manager");

    // Mission Control with the deps src/main/index.ts gives it: no workspace manager.
    const ctrl = createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: daemon.getConfigStore(),
      dataDir: () => dataDir,
      workspaceDir,
      board: () => daemon.getMissionBoard(),
      approvalDesk: () => daemon.getApprovalDesk(),
      memoryStore: () => daemon.getMemoryStore(),
      episodic: () => daemon.getEpisodicGraph(),
      orders: () => daemon.getStandingOrders(),
      skills: () => daemon.getCompiledSkills(),
      traces: daemon.traces,
      recall: () => daemon.getRecall(),
      brain: () => daemon.getBrain(),
      isAuthorizedSender: (ev) => (ev as { sender?: { id?: number } }).sender?.id === 7,
    });
    ctrl.registerIpc();
    const handler = (channel: string) => {
      const fn = ipcHandlers.get(channel);
      if (!fn) throw new Error(`Expected ${channel} handler`);
      return fn;
    };
    const action = handler("mc:mission-action");
    const frame = handler("mc:workspace-frame");
    const input = handler("mc:workspace-input");
    const ev = { sender: { id: 7 } };
    type ActionResult = { ok: boolean; message: string };

    const created = (await action(ev, "mc-ws", "workspace:create")) as ActionResult;
    expect(created.ok).toBe(true);
    // It is the daemon's workspace, not one Mission Control keeps for itself.
    const listed = await manager.list();
    expect(listed).toHaveLength(1);
    const id = listed[0]?.id ?? "";
    expect(listed[0]?.backend).toBe("test-double");

    await action(ev, id, "workspace:watch");
    expect((await manager.list())[0]?.state).toBe("user_watching");
    const shot = (await frame(ev, id)) as { ok: boolean; frame?: { mimeType: string } };
    expect(shot).toMatchObject({ ok: true, frame: { mimeType: "image/png" } });

    // The user's input is refused until they take over, then forwarded.
    const click = { kind: "pointer_click", x: 10, y: 20 };
    expect(await input(ev, id, click)).toMatchObject({ ok: false });
    await action(ev, id, "workspace:takeover");
    expect((await manager.list())[0]?.control).toBe("user_control");
    expect(await input(ev, id, click)).toMatchObject({ ok: true });

    await action(ev, id, "workspace:handback");
    expect((await manager.list())[0]?.control).toBe("agent_control");
    expect(await input(ev, id, click)).toMatchObject({ ok: false });

    await action(ev, id, "workspace:stop");
    expect(await manager.list()).toEqual([]);
    expect((await manager.list({ includeStopped: true }))[0]?.state).toBe("stopped");

    // Another window gets nothing.
    expect(await action({ sender: { id: 8 } }, "mc-ws-bad", "workspace:create")).toMatchObject({
      ok: false,
    });
  }, testLimit(30_000));

  it("tells the user why, and makes nothing, when this computer cannot run an isolated workspace", async () => {
    const root = await makeTempDir("astra-mc-ws-none-");
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const { attachMissionControlRuntime, createMissionControlIpc } =
      await import("../src/main/missionControlIpc.ts");
    attachMissionControlRuntime(null);

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      encryptionPassphrase: "mc-ws-none-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    // The real manager with the real drivers, on a host that has no display server installed.
    registerWorkspaceWorkflowSubsystem(daemon, {
      workspaces: new IsolatedWorkspaceManager({
        runtimeDir: join(root, "ws"),
        workspaceDir,
        dataDir,
        hostProbe: {
          platform: "linux",
          hasProgram: async (name) => name === "python3" || name === "bwrap",
          canLoadLibraries: async () => true,
        },
      }),
    });
    await daemon.start();
    const manager = daemon.getWorkspaceManager();
    if (!manager) throw new Error("Expected the daemon's workspace manager");

    const ctrl = createMissionControlIpc({
      appOrigin: "astranavi://app",
      config: daemon.getConfigStore(),
      dataDir: () => dataDir,
      workspaceDir,
      board: () => daemon.getMissionBoard(),
      approvalDesk: () => daemon.getApprovalDesk(),
      memoryStore: () => daemon.getMemoryStore(),
      episodic: () => daemon.getEpisodicGraph(),
      orders: () => daemon.getStandingOrders(),
      skills: () => daemon.getCompiledSkills(),
      traces: daemon.traces,
      recall: () => daemon.getRecall(),
      brain: () => daemon.getBrain(),
      isAuthorizedSender: (ev) => (ev as { sender?: { id?: number } }).sender?.id === 7,
    });
    ctrl.registerIpc();
    const ev = { sender: { id: 7 } };
    const missionAction = ipcHandlers.get("mc:mission-action");
    if (!missionAction) throw new Error("Expected the workspace handler");
    expect(ipcHandlers.get("mc:workspace-action")).toBeUndefined();

    // The button in the panel says why, and what to install.
    const refused = (await missionAction(ev, "Agent Workspace 1", "workspace:create")) as {
      ok: boolean;
      message: string;
    };
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("The isolated workspace is not available on this system");
    expect(refused.message).toContain("sudo apt install xvfb libxtst6 python3");
    expect(await manager.list({ includeStopped: true })).toEqual([]);
  }, testLimit(30_000));

  it("renders Policy Replay panel with Ratification-Gated Compiled Skills copy instead of Preview Only (F16d/F17f)", async () => {
    (globalThis as Record<string, unknown>)["document"] = {
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    };

    const policyReplayPath = "../src/renderer/src/mission-control/policyReplay.ts";
    const { renderPolicyReplayPanel } = (await import(policyReplayPath)) as {
      renderPolicyReplayPanel: (
        container: FakeElement,
        policyGraph: {
          ok: boolean;
          counts: { critical: number; warning: number; info: number };
          nodes: unknown[];
          edges: unknown[];
          findings: unknown[];
        },
        orders: unknown[],
        skills: unknown[],
        turns: unknown[],
        handlers: {
          onVerifyPolicies: () => Promise<unknown>;
          onCancelOrder: (id: string) => Promise<void>;
          onSkillAction: (id: string, action: "ratify" | "revoke") => Promise<void>;
          onRunReplay: (bundlePath?: string) => Promise<unknown>;
        },
      ) => void;
    };

    const root = new FakeElement("div");
    renderPolicyReplayPanel(
      root,
      {
        ok: true,
        counts: { critical: 0, warning: 0, info: 0 },
        nodes: [],
        edges: [],
        findings: [],
      },
      [],
      [
        {
          id: "sk-1",
          slug: "deploy-check",
          name: "Deploy Check",
          status: "active",
          stepCount: 2,
          requiredCapabilities: ["read_files"],
        },
      ],
      [],
      {
        onVerifyPolicies: async () => ({
          ok: true,
          counts: { critical: 0, warning: 0, info: 0 },
          nodes: [],
          edges: [],
          findings: [],
        }),
        onCancelOrder: async () => undefined,
        onSkillAction: async () => undefined,
        onRunReplay: async () => ({ ok: true, message: "ok" }),
      },
    );

    const collectText = (el: FakeElement): string =>
      [el.textContent, ...el.children.map((c) => collectText(c))].join("\n");
    const text = collectText(root);
    expect(text).toContain("Compiled Skills (1)");
    expect(text).toContain("Ratification-Gated");
    expect(text).toContain("skill:<slug>");
    expect(text).not.toContain("Preview Only — Not Wired to Chat");
    expect(text).not.toContain("not wired into the runtime yet");
  });
});
