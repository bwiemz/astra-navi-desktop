import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentQueueManager,
  registerWorkspaceWorkflowSubsystem,
} from "../src/core/agentQueue.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testDoubleDriver } from "./helpers/workspaceTestDouble.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("F3.3 Concurrent Agent Queue & Subsystem RPC", () => {
  it("schedules jobs by priority and respects maxConcurrency and maxQueueSize", async () => {
    const queue = new AgentQueueManager({ maxConcurrency: 2, maxQueueSize: 4 });
    cleanups.push(() => queue.dispose());

    const order: string[] = [];
    const resolvers = new Map<string, () => void>();

    const makeRunner = (label: string) => async () => {
      order.push(label);
      await new Promise<void>((resolve) => {
        resolvers.set(label, resolve);
      });
      return label;
    };

    const j1 = await queue.enqueue({ id: "j1", title: "Low", priority: 1, run: makeRunner("j1") });
    const j2 = await queue.enqueue({ id: "j2", title: "Med", priority: 5, run: makeRunner("j2") });
    const j3 = await queue.enqueue({ id: "j3", title: "Lower", priority: 2, run: makeRunner("j3") });
    const j4 = await queue.enqueue({ id: "j4", title: "High", priority: 10, run: makeRunner("j4") });

    expect(j1.state).toBe("running");
    expect(j2.state).toBe("running");
    expect(j3.state).toBe("queued");
    expect(j4.state).toBe("queued");

    // Queue full (4 active)
    await expect(queue.enqueue({ title: "Overflow" })).rejects.toThrow(/capacity limit/i);

    // Finish j1 -> j4 (highest priority) should run before j3!
    resolvers.get("j1")?.();
    await new Promise((r) => setTimeout(r, 30));
    expect((await queue.get("j1"))?.state).toBe("done");
    expect((await queue.get("j4"))?.state).toBe("running");
    expect((await queue.get("j3"))?.state).toBe("queued");
    expect(order).toEqual(["j1", "j2", "j4"]);

    resolvers.get("j2")?.();
    resolvers.get("j4")?.();
    await new Promise((r) => setTimeout(r, 30));
    resolvers.get("j3")?.();
    await new Promise((r) => setTimeout(r, 30));

    expect((await queue.get("j3"))?.state).toBe("done");
  });

  it("rejects invalid job specs and enforces pause/resume/cancel state transitions", async () => {
    const queue = new AgentQueueManager({ maxConcurrency: 1 });
    cleanups.push(() => queue.dispose());

    await expect(queue.enqueue({ title: "   " })).rejects.toThrow(/non-empty/i);
    await expect(queue.enqueue({ title: "Bad\u200bTitle" })).rejects.toThrow(/invisible/i);

    const a = await queue.enqueue({ id: "job-a", title: "Job A" });
    await expect(queue.enqueue({ id: "job-a", title: "Dup" })).rejects.toThrow(/already exists/i);
    expect(a.state).toBe("running");

    const paused = await queue.pause(a.id);
    expect(paused.state).toBe("paused");
    await expect(queue.pause(a.id)).rejects.toThrow(/already paused/i);

    const resumed = await queue.resume(a.id);
    expect(resumed.state).toBe("running");

    const cancelled = await queue.cancel(a.id);
    expect(cancelled.state).toBe("cancelled");
    await expect(queue.resume(a.id)).rejects.toThrow(/terminal/i);
    await expect(queue.pause("missing-id")).rejects.toThrow(/Unknown/i);
  });

  it("synchronizes workspace takeover and handback with running agent queue jobs", async () => {
    const dir = await makeTempDir("astra-f33-takeover-");
    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir: dir,
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    const queue = new AgentQueueManager({ maxConcurrency: 2, workspaceManager: workspaces });
    cleanups.push(async () => {
      await queue.dispose();
      await workspaces.dispose();
    });

    const ws = await workspaces.create({ name: "ws-sync" });
    let aborted = false;
    let runs = 0;
    const job = await queue.enqueue({
      id: "ws-job",
      title: "Browser Automation",
      workspaceId: ws.id,
      // Stops when told to, as a run must, by throwing (returning would mean its work was
      // done): the queue holds a resumed job back until the run it stopped has returned, so
      // a job never runs twice at once.
      run: async ({ signal }) => {
        runs += 1;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5000);
          signal.addEventListener("abort", () => {
            aborted = true;
            clearTimeout(timer);
            reject(new Error("Stopped."));
          });
        });
      },
    });
    expect(job.state).toBe("running");

    await workspaces.takeover(ws.id);
    expect(aborted).toBe(true);
    expect((await queue.get(job.id))?.state).toBe("takeover");

    await workspaces.handback(ws.id);
    await vi.waitFor(async () => {
      expect((await queue.get(job.id))?.state).toBe("running");
    });
    expect(runs).toBe(2);
  });

  it("registers workspace-workflow subsystem on AstraDaemon and serves authenticated IPC RPCs", async () => {
    const dir = await makeTempDir("astra-f33-daemon-");
    const dataDir = join(dir, "data");
    const sockPath = join(dir, "daemon.sock");
    const tokenPath = join(dir, "daemon.token");

    const daemon = new AstraDaemon({
      socketPath: sockPath,
      tokenFile: tokenPath,
      dataDirOverride: dataDir,
      startIpcServer: true,
      skipBackgroundTimers: true,
    });
    // The RPC plumbing is what is tested here; the display behind it is the stand-in.
    registerWorkspaceWorkflowSubsystem(daemon, {
      workspaces: new IsolatedWorkspaceManager({
        runtimeDir: join(dir, "ws"),
        workspaceDir: dir,
        dataDir,
        driver: testDoubleDriver(),
      }),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const health = await daemon.health();
    expect(health.subsystems?.["workspace-workflow"]?.ok).toBe(true);

    const client = new DaemonIpcClient({ socketPath: sockPath, tokenFile: tokenPath });
    const badClient = new DaemonIpcClient({ socketPath: sockPath, token: "wrong-token" });

    await expect(badClient.call("workspace.list")).rejects.toThrow(/Unauthorized/i);

    const created = (await client.call("workspace.create", { name: "ipc-ws" })) as { id: string };
    expect(created.id).toBeTruthy();
    const wsList = (await client.call("workspace.list")) as { workspaces: { id: string }[] };
    expect(wsList.workspaces.some((w) => w.id === created.id)).toBe(true);

    await expect(client.call("workspace.watch", { id: created.id })).resolves.toBeDefined();
    await expect(client.call("workspace.takeover", { id: created.id })).resolves.toBeDefined();
    await expect(client.call("workspace.handback", { id: created.id })).resolves.toBeDefined();

    const enqueued = (await client.call("queue.enqueue", { title: "Daemon Task" })) as { id: string };
    await expect(client.call("queue.pause", { id: enqueued.id })).resolves.toMatchObject({ state: "paused" });
    await expect(client.call("queue.resume", { id: enqueued.id })).resolves.toMatchObject({ state: "running" });
    await expect(client.call("queue.cancel", { id: enqueued.id })).resolves.toMatchObject({ state: "cancelled" });
    await expect(client.call("queue.pause", {})).rejects.toThrow();

    await expect(client.call("workflow.recordStart", { name: "Daemon Flow" })).resolves.toBeDefined();
    await expect(
      client.call("workflow.recordStep", {
        tier: "os_api",
        tool: "calculate",
        args: { expression: "2 + 2" },
        preCheck: { kind: "always_pass" },
      }),
    ).resolves.toBeDefined();
    const stopped = (await client.call("workflow.recordStop", {})) as { id: string };
    const runRes = (await client.call("workflow.run", { workflowId: stopped.id, params: {} })) as {
      ok: boolean;
      llmCalls: number;
    };
    expect(runRes.ok).toBe(true);
    expect(runRes.llmCalls).toBe(0);

    // RPC input validation: rejects non-array mounts and missing/spoofed workspace.input
    await expect(client.call("workspace.create", { mounts: 12345 })).rejects.toThrow();
    await expect(
      client.call("workspace.input", { id: created.id, event: {} }),
    ).rejects.toThrow();
    await expect(
      client.call("workspace.input", {
        id: created.id,
        event: { kind: "pointer_click", x: 1, y: 1, source: "agent" },
      }),
    ).rejects.toThrow(/agent/i);
  });

  it("blocks queued and newly-enqueued jobs on a workspace under user_takeover while keeping other workspaces unstarved", async () => {
    const dir = await makeTempDir("astra-f33-lock-");
    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir: dir,
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    const queue = new AgentQueueManager({ maxConcurrency: 1, workspaceManager: workspaces });
    cleanups.push(async () => {
      await queue.dispose();
      await workspaces.dispose();
    });

    const wsA = await workspaces.create({ id: "ws-a", name: "Workspace A" });
    const wsB = await workspaces.create({ id: "ws-b", name: "Workspace B" });

    const started: string[] = [];
    let releaseJ1: (() => void) | undefined;

    let j1Runs = 0;
    await queue.enqueue({
      id: "j1",
      title: "Job 1 on A",
      workspaceId: wsA.id,
      run: async ({ signal }) => {
        j1Runs += 1;
        started.push("j1");
        if (j1Runs === 1) {
          // Stopped by the takeover before its work is done, so it throws: a run that
          // returns has finished, and the queue would keep that result.
          await new Promise<void>((resolve, reject) => {
            releaseJ1 = resolve;
            signal.addEventListener("abort", () => reject(new Error("Stopped.")), {
              once: true,
            });
          });
        }
      },
    });
    const j2 = await queue.enqueue({
      id: "j2",
      title: "Job 2 queued on A",
      workspaceId: wsA.id,
      run: async () => {
        started.push("j2");
      },
    });
    const j3 = await queue.enqueue({
      id: "j3",
      title: "Job 3 queued on B",
      workspaceId: wsB.id,
      run: async () => {
        started.push("j3");
      },
    });
    expect(j2.state).toBe("queued");
    expect(j3.state).toBe("queued");

    await workspaces.takeover(wsA.id);
    releaseJ1?.();
    await new Promise((r) => setTimeout(r, 40));

    // j1 & j2 must both be in takeover; j3 on ws-b must run & finish unstarved!
    expect((await queue.get("j1"))?.state).toBe("takeover");
    expect((await queue.get("j2"))?.state).toBe("takeover");
    expect((await queue.get("j3"))?.state).toBe("done");
    expect(started).toEqual(["j1", "j3"]);

    // Newly enqueued j4 on ws-a during takeover must NOT start
    const j4 = await queue.enqueue({
      id: "j4",
      title: "Job 4 during takeover on A",
      workspaceId: wsA.id,
      run: async () => {
        started.push("j4");
      },
    });
    expect(j4.state).toBe("takeover");
    await new Promise((r) => setTimeout(r, 40));
    expect((await queue.get("j4"))?.state).toBe("takeover");
    expect(started).toEqual(["j1", "j3"]);

    // Handback resumes and completes j1, j2, j4
    await workspaces.handback(wsA.id);
    await new Promise((r) => setTimeout(r, 60));
    expect((await queue.get("j1"))?.state).toBe("done");
    expect((await queue.get("j2"))?.state).toBe("done");
    expect((await queue.get("j4"))?.state).toBe("done");
  });

  it("pumps jobs moved to queued via resume() during user_takeover when handback() fires without takeover jobs", async () => {
    const dir = await makeTempDir("astra-f33-queued-handback-");
    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir: dir,
      workspaceDir: dir,
      driver: testDoubleDriver(),
    });
    const queue = new AgentQueueManager({ maxConcurrency: 2, workspaceManager: workspaces });
    cleanups.push(async () => {
      await queue.dispose();
      await workspaces.dispose();
    });

    const wsA = await workspaces.create({ id: "ws-a", name: "Workspace A" });
    await workspaces.takeover(wsA.id);

    let ran = false;
    const job = await queue.enqueue({
      id: "j-approval",
      title: "Approval during takeover",
      workspaceId: wsA.id,
      requiresApproval: true,
      run: async () => {
        ran = true;
        return "approved-ok";
      },
    });
    expect(job.state).toBe("waiting_approval");

    const resumed = await queue.resume(job.id);
    expect(resumed.state).toBe("queued");
    await new Promise((r) => setTimeout(r, 30));
    expect(ran).toBe(false);
    expect((await queue.get(job.id))?.state).toBe("queued");

    await workspaces.handback(wsA.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toBe(true);
    const done = await queue.get(job.id);
    expect(done?.state).toBe("done");
    expect(done?.output).toBe("approved-ok");
  });
});
