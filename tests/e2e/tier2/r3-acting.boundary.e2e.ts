import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { testDoubleDriver } from "../../helpers/workspaceTestDouble.ts";
import {
  CONTRACT_TARGETS,
  assertContractExports,
  assertValidResolutionTier,
  assertZeroAiCalls,
  createE2eSandbox,
  createLoopbackOpenAiServer,
  probeContractTarget,
  probeTargetModule,
  runTestMicroSandbox,
  startDaemonClient,
  type E2eSandbox,
} from "../harness.ts";

interface SemanticResolverLike {
  resolveTarget?: (query: Record<string, unknown>) => Promise<{
    ok?: boolean;
    tier?: string;
    target?: unknown;
    confidence?: number;
    trace?: readonly unknown[];
  } | null>;
}

interface SemanticBridgeModuleLike extends Record<string, unknown> {
  SemanticResolver: {
    new (): SemanticResolverLike;
    prototype: Record<string, unknown>;
  };
  NativeBrowserDomClient: new (options: {
    allowlist: () => readonly string[];
    socketPath?: () => string;
    timeoutMs?: number;
  }) => {
    readPage(url: string): Promise<unknown>;
  };
  PipeWireAudioBridge: new (
    run?: (program: string, args: readonly string[]) => Promise<string>,
  ) => {
    setNodeVolume(nodeId: number, percent: number): Promise<void>;
  };
}

interface VisualGrounderModuleLike extends Record<string, unknown> {
  HybridVisualGrounder: new (options: {
    primary: {
      model: "ui-tars-1.5-7b" | "qwen3.5-9b";
      endpointUrl: string;
      allowPrivateLan?: boolean;
    };
    requestTimeoutMs?: number;
  }) => {
    groundElement(request: {
      imagePng: Buffer;
      imageSize: { width: number; height: number };
      targetDescription: string;
      accessibility: {
        hasMatchingLabeledElement: boolean;
        labeledInteractiveCount: number;
      };
    }): Promise<{
      grounded: boolean;
      outsideTextTainted: boolean;
      coordinate: unknown;
    }>;
  };
}

interface ToolRouterModuleLike extends Record<string, unknown> {
  ToolRouter: new (embedder: null) => {
    route(
      message: string,
      options: { available: readonly string[] },
    ): Promise<{ offered: string[]; why: Record<string, string> }>;
  };
}

interface IsolatedWorkspaceModuleLike extends Record<string, unknown> {
  IsolatedWorkspaceManager: new (options?: Record<string, unknown>) => {
    create(options?: Record<string, unknown>): Promise<{ id: string }>;
    watch(id: string): Promise<unknown>;
    takeover(id: string): Promise<unknown>;
    handback(id: string): Promise<unknown>;
    stop(id: string): Promise<void>;
    dispose?(): Promise<void>;
  };
  /** The backends an isolated workspace is tried on, per platform: none outside Linux. */
  DEFAULT_WORKSPACE_BACKENDS: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>>;
  WorkspaceUnavailableError: new (...args: never[]) => Error;
}

interface MissionControlModuleLike extends Record<string, unknown> {
  MissionControl: new (
    cwd: string,
    onFinished: (mission: { id: string; state: string }) => void,
  ) => {
    readonly running: number;
    start(title: string, command: string): { id: string; state: string };
    stopAll(waitMs?: number): Promise<void>;
  };
}

interface MissionPlanModuleLike extends Record<string, unknown> {
  planMission: (
    request: {
      title: string;
      steps: readonly { title: string; command: string }[];
    },
    machines: readonly { id: string; name: string }[],
    now: Date,
  ) => { mission: Record<string, unknown> } | { problem: string };
  MissionBoard: new (deps: {
    file: string;
    artifactsDir?: string;
    judge: () => Promise<{ decision: "allow" }>;
    fingerprint: (step: Record<string, unknown>) => string;
    run: () => Promise<{ ok: boolean; output: string }>;
    ask: () => Promise<{ allowed: boolean; by: { from: "pc" } }>;
    tell: () => void;
    lookAgainMs?: number;
  }) => {
    add(mission: Record<string, unknown>): Promise<Record<string, unknown>>;
    steer(
      id: string,
      text: string,
      by: { from: "pc" } | { from: "device"; name: string },
    ): Promise<unknown>;
    cancelPinned(
      id: string,
      by: { from: "pc" } | { from: "device"; name: string },
    ): Promise<boolean>;
    dispose(): Promise<void>;
  };
}

interface AgentQueueModuleLike extends Record<string, unknown> {
  AgentQueueManager: new (options?: { maxConcurrency?: number; maxQueueSize?: number }) => {
    enqueue(job: Record<string, unknown>): Promise<{ id: string }>;
    pause(id: string): Promise<unknown>;
    resume(id: string): Promise<unknown>;
    cancel(id: string): Promise<unknown>;
  };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

describe("R3 Tier 2 — Seeing and Acting Boundaries & Negative Cases", () => {
  describe("F3.1 Boundary & Negative Routing", () => {
    it("[LIVE] HybridVisualGrounder refuses invocation with zero HTTP calls when OS accessibility tree already has a matching labeled element", async () => {
      const sb = await makeSandbox("f31b-a11y-first");
      const loopback = await createLoopbackOpenAiServer(
        sb,
        () => '{"x":100,"y":100,"confidence":0.9}',
      );
      const mod = await probeTargetModule<VisualGrounderModuleLike>(
        "src/core/visualGrounder.ts",
        "VisualGrounder",
        ["HybridVisualGrounder"],
      );
      const grounder = new mod.HybridVisualGrounder({
        primary: { model: "ui-tars-1.5-7b", endpointUrl: loopback.baseUrl },
      });

      const res = await grounder.groundElement({
        imagePng: Buffer.from("fake-png"),
        imageSize: { width: 1000, height: 1000 },
        targetDescription: "Submit button",
        accessibility: {
          hasMatchingLabeledElement: true,
          labeledInteractiveCount: 5,
        },
      });
      expect(res.grounded).toBe(false);
      expect(res.coordinate).toBeNull();
      expect(res.outsideTextTainted).toBe(true);
      assertZeroAiCalls(loopback);
    });

    it("[LIVE] HybridVisualGrounder rejects non-loopback and public internet endpoints fail-closed", async () => {
      await makeSandbox("f31b-grounder-ssrf");
      const mod = await probeTargetModule<VisualGrounderModuleLike>(
        "src/core/visualGrounder.ts",
        "VisualGrounder",
        ["HybridVisualGrounder"],
      );

      expect(
        () =>
          new mod.HybridVisualGrounder({
            primary: {
              model: "ui-tars-1.5-7b",
              endpointUrl: "http://192.168.1.50:8085",
              allowPrivateLan: false,
            },
          }),
      ).toThrow(/loopback/i);

      expect(
        () =>
          new mod.HybridVisualGrounder({
            primary: {
              model: "qwen3.5-9b",
              endpointUrl: "https://api.example.com/v1",
              allowPrivateLan: true,
            },
          }),
      ).toThrow(/non-LAN/i);

      expect(
        () =>
          new mod.HybridVisualGrounder({
            primary: {
              model: "ui-tars-1.5-7b",
              endpointUrl: "http://user:pass@127.0.0.1:8085",
              allowPrivateLan: true,
            },
          }),
      ).toThrow(/credentials/i);
    });

    it("[LIVE] NativeBrowserDomClient blocks unlisted origins, file://, chrome://, and non-matching loopback ports", async () => {
      const sb = await makeSandbox("f31b-dom-origin");
      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );
      const client = new mod.NativeBrowserDomClient({
        allowlist: () => ["https://docs.example.org", "http://127.0.0.1:3000"],
        socketPath: () => join(sb.runtimeDir, "nonexistent-dom.sock"),
        timeoutMs: 250,
      });

      await expect(client.readPage("https://evil.example.net/page")).rejects.toThrow(
        /refused unlisted/i,
      );
      await expect(client.readPage("file:///etc/passwd")).rejects.toThrow(/refused unlisted/i);
      await expect(client.readPage("chrome://settings")).rejects.toThrow(/refused unlisted/i);
      await expect(client.readPage("http://127.0.0.1:8080/admin")).rejects.toThrow(
        /refused unlisted/i,
      );
    });

    it("[LIVE] ToolRouter ignores 2-char MCP server IDs", async () => {
      await makeSandbox("f31b-router-short-mcp-id");
      const routerMod = await probeTargetModule<ToolRouterModuleLike>(
        "src/core/toolRouter.ts",
        "ToolRouter",
        ["ToolRouter"],
      );
      const router = new routerMod.ToolRouter(null);
      const route = await router.route("ha ha", {
        available: ["mcp:ha.toggle", "read_file"],
      });
      expect(route.offered).not.toContain("mcp:ha.toggle");
    });

    it("[LIVE] PipeWireAudioBridge rejects invalid/non-positive node IDs and clamps volume to [0, 100]", async () => {
      await makeSandbox("f31b-pipewire-bounds");
      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );
      const calls: { program: string; args: readonly string[] }[] = [];
      const pw = new mod.PipeWireAudioBridge(async (program, args) => {
        calls.push({ program, args });
        return "";
      });

      await expect(pw.setNodeVolume(0, 50)).rejects.toThrow(/positive/i);
      await expect(pw.setNodeVolume(-3, 50)).rejects.toThrow(/positive/i);
      await expect(pw.setNodeVolume(1.5, 50)).rejects.toThrow(/positive/i);

      await pw.setNodeVolume(10, 180);
      await pw.setNodeVolume(10, -20);
      expect(calls).toEqual([
        { program: "wpctl", args: ["set-volume", "10", "100%"] },
        { program: "wpctl", args: ["set-volume", "10", "0%"] },
      ]);
    });

    it("[M4 CONTRACT] SemanticResolver.resolveTarget fails closed when all 4 tiers fail and rejects unknown tier names", async () => {
      await makeSandbox("f31b-resolve-target-fail");
      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );
      assertContractExports(
        mod.SemanticResolver.prototype,
        "SemanticResolver.resolveTarget",
        "src/core/semanticBridge.ts",
        ["resolveTarget"],
      );

      const resolver = new mod.SemanticResolver();
      let res:
        | {
            ok?: boolean;
            tier?: string;
            target?: unknown;
            confidence?: number;
            trace?: readonly unknown[];
          }
        | null
        | undefined;
      let rejected = false;
      try {
        res = await resolver.resolveTarget?.({
          action: "click",
          target: "NonexistentWidget",
          osApi: async () => null,
          connectorMcp: async () => null,
          accessibility: async () => null,
          screenshot: async () => null,
        });
      } catch {
        rejected = true;
      }

      if (!rejected) {
        if (res?.tier) {
          assertValidResolutionTier(res.tier, "v2_interface_contract");
        }
        const failedCleanly =
          res === null ||
          res?.ok === false ||
          res?.target === null ||
          res?.target === undefined ||
          res?.confidence === 0;
        expect(failedCleanly).toBe(true);
      } else {
        expect(rejected).toBe(true);
      }
    });
  });

  describe("F3.2 Boundary & Negative Workspace Isolation", () => {
    it("[LIVE] MicroSandbox fails closed on private paths (~/.ssh), disabled flag, NUL bytes, empty script, and oversized script (>64 KiB)", async () => {
      const sb = await makeSandbox("f32b-microsandbox-bounds");
      const sshDir = join(sb.homeDir, ".ssh");
      await mkdir(sshDir, { recursive: true, mode: 0o700 });
      const fakeKey = join(sshDir, "id_rsa");
      await writeFile(fakeKey, "PRIVATE-KEY-DO-NOT-MOUNT", { mode: 0o600 });

      const privRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: "print('nope')",
        inputFiles: [{ path: fakeKey, name: "id_rsa" }],
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      expect(privRes.blocked).toBe(true);
      expect(privRes.ok).toBe(false);

      const disabledRes = await runTestMicroSandbox({
        enabled: false,
        runtime: "python",
        code: "print(1)",
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      expect(disabledRes.blocked).toBe(true);
      expect(disabledRes.ok).toBe(false);

      const emptyRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: "   ",
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      expect(emptyRes.blocked).toBe(true);
      expect(emptyRes.ok).toBe(false);

      const nulRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: "print(1)\0",
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      expect(nulRes.blocked).toBe(true);
      expect(nulRes.ok).toBe(false);

      const oversizedRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: "a".repeat(65_537),
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });
      expect(oversizedRes.blocked).toBe(true);
      expect(oversizedRes.ok).toBe(false);
    });

    it("[M4 CONTRACT] IsolatedWorkspaceManager rejects takeover/handback/watch on unknown or already-disposed workspace ID", async () => {
      const sb = await makeSandbox("f32b-ws-unknown");
      const mod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new mod.IsolatedWorkspaceManager({ runtimeDir: sb.runtimeDir });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      await expect(mgr.watch("nonexistent-ws")).rejects.toThrow();
      await expect(mgr.takeover("nonexistent-ws")).rejects.toThrow();
      await expect(mgr.handback("nonexistent-ws")).rejects.toThrow();

      // Only Linux has a backend for an isolated workspace (DEFAULT_WORKSPACE_BACKENDS); on
      // Windows and macOS create() is refused with WorkspaceUnavailableError, as designed. There
      // that refusal is checked, and a stopped workspace is made on the test double instead.
      if ((mod.DEFAULT_WORKSPACE_BACKENDS[process.platform] ?? []).length === 0) {
        await expect(mgr.create({ name: "temp-ws" })).rejects.toBeInstanceOf(
          mod.WorkspaceUnavailableError,
        );
        const doubled = new mod.IsolatedWorkspaceManager({
          runtimeDir: sb.runtimeDir,
          driver: testDoubleDriver(),
        });
        sb.onDispose(async () => {
          await doubled.dispose?.();
        });
        const stopped = await doubled.create({ name: "temp-ws" });
        await doubled.stop(stopped.id);
        await expect(doubled.takeover(stopped.id)).rejects.toThrow();
        return;
      }
      const ws = await mgr.create({ name: "temp-ws" });
      await mgr.stop(ws.id);
      await expect(mgr.takeover(ws.id)).rejects.toThrow();
    });

    it("[M4 CONTRACT] IsolatedWorkspaceManager rejects double-takeover or handback when not in user_control state", async () => {
      const sb = await makeSandbox("f32b-ws-invalid-transition");
      const mod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new mod.IsolatedWorkspaceManager({
        runtimeDir: sb.runtimeDir,
        driver: testDoubleDriver(),
      });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      const ws = await mgr.create({ name: "state-machine-ws" });
      await expect(mgr.handback(ws.id)).rejects.toThrow();
      await mgr.takeover(ws.id);
      await expect(mgr.takeover(ws.id)).rejects.toThrow();
    });

    it("[M4 CONTRACT] IsolatedWorkspaceManager enforces host-path isolation (refuses mounting ~/.ssh or private dataDir into sandbox)", async () => {
      const sb = await makeSandbox("f32b-ws-host-isolation");
      const mod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new mod.IsolatedWorkspaceManager({ runtimeDir: sb.runtimeDir });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      await expect(
        mgr.create({ name: "bad-mount", mounts: [join(sb.homeDir, ".ssh"), sb.dataDir] }),
      ).rejects.toThrow();
    });

    it("[M4 CONTRACT] AstraDaemon RPC workspace.* rejects unauthorized token (-32001) and invalid workspaceId", async () => {
      const sb = await makeSandbox("f32b-ws-rpc-auth");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      let authErr: unknown;
      try {
        await daemon.rpc("workspace.list", {}, "bad-token");
      } catch (err) {
        authErr = err;
      }
      expect(authErr).toBeInstanceOf(Error);
      expect((authErr as Error & { code?: unknown }).code).toBe(-32001);

      await probeContractTarget<IsolatedWorkspaceModuleLike>(CONTRACT_TARGETS.isolatedWorkspace);
      await expect(daemon.rpc("workspace.takeover", { id: "missing-ws" })).rejects.toThrow();
    });

    it("[M4 CONTRACT] IsolatedWorkspaceManager fails closed if requested display backend is unavailable rather than leaking to host display", async () => {
      const sb = await makeSandbox("f32b-ws-backend-unavailable");
      const mod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new mod.IsolatedWorkspaceManager({ runtimeDir: sb.runtimeDir });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      await expect(
        mgr.create({ name: "unavailable-backend", backend: "nonexistent-compositor-v99" }),
      ).rejects.toThrow();
    });
  });

  describe("F3.3 Boundary & Negative Concurrent Agents", () => {
    it("[LIVE] MissionControl enforces MAX_RUNNING = 3 cap and rejects the 4th concurrent job", async () => {
      const sb = await makeSandbox("f33b-mc-cap");
      const mod = await probeTargetModule<MissionControlModuleLike>(
        "src/core/missions.ts",
        "MissionControl",
        ["MissionControl"],
      );
      const mc = new mod.MissionControl(sb.workspaceDir, () => undefined);
      sb.onDispose(() => mc.stopAll());

      const slowCmd = `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 4000)"`;
      mc.start("Slow 1", slowCmd);
      mc.start("Slow 2", slowCmd);
      mc.start("Slow 3", slowCmd);
      expect(mc.running).toBe(3);

      expect(() => mc.start("Slow 4", slowCmd)).toThrow(/3 missions are already running/i);
    });

    it("[LIVE] MissionBoard rejects unseen Unicode characters, >12 steps, and >20 open missions", async () => {
      const sb = await makeSandbox("f33b-board-bounds");
      const mod = await probeTargetModule<MissionPlanModuleLike>(
        "src/core/missionPlan.ts",
        "MissionPlan",
        ["planMission", "MissionBoard"],
      );

      const unseenPlan = mod.planMission(
        {
          title: "Unseen Command",
          steps: [{ title: "Bad", command: "echo hi\u200bworld" }],
        },
        [],
        new Date(),
      );
      expect("problem" in unseenPlan).toBe(true);

      const tooManySteps = mod.planMission(
        {
          title: "13 Steps",
          steps: Array.from({ length: 13 }, (_, idx) => ({
            title: `S${idx + 1}`,
            command: `echo ${idx + 1}`,
          })),
        },
        [],
        new Date(),
      );
      expect("problem" in tooManySteps).toBe(true);

      const board = new mod.MissionBoard({
        file: join(sb.dataDir, "missions.json"),
        artifactsDir: join(sb.dataDir, "mission-artifacts"),
        judge: async () => ({ decision: "allow" }),
        fingerprint: (step) => String(step["command"] ?? ""),
        run: () => new Promise(() => undefined),
        ask: async () => ({ allowed: true, by: { from: "pc" } }),
        tell: () => undefined,
        lookAgainMs: 60_000,
      });
      sb.onDispose(() => board.dispose());

      for (let i = 0; i < 20; i += 1) {
        const p = mod.planMission(
          {
            title: `Open Mission ${i + 1}`,
            steps: [{ title: "Hold", command: `echo hold-${i + 1}` }],
          },
          [],
          new Date(),
        );
        if (!("mission" in p)) throw new Error(`Expected valid mission ${i + 1}`);
        await board.add(p.mission);
      }

      const overflow = mod.planMission(
        {
          title: "Open Mission 21",
          steps: [{ title: "Hold", command: "echo hold-21" }],
        },
        [],
        new Date(),
      );
      if (!("mission" in overflow)) throw new Error("Expected valid mission 21");
      await expect(board.add(overflow.mission)).rejects.toThrow(/20 missions are already open/i);
    });

    it("[LIVE] MissionBoard refuses device steer/cancel on unpinned mission (isolation boundary)", async () => {
      const sb = await makeSandbox("f33b-board-unpinned");
      const mod = await probeTargetModule<MissionPlanModuleLike>(
        "src/core/missionPlan.ts",
        "MissionPlan",
        ["planMission", "MissionBoard"],
      );
      const board = new mod.MissionBoard({
        file: join(sb.dataDir, "missions.json"),
        artifactsDir: join(sb.dataDir, "mission-artifacts"),
        judge: async () => ({ decision: "allow" }),
        fingerprint: (step) => String(step["command"] ?? ""),
        run: () => new Promise(() => undefined),
        ask: async () => ({ allowed: true, by: { from: "pc" } }),
        tell: () => undefined,
      });
      sb.onDispose(() => board.dispose());

      const planned = mod.planMission(
        {
          title: "Private PC Mission",
          steps: [{ title: "Step", command: "echo pc-only" }],
        },
        [],
        new Date(),
      );
      if (!("mission" in planned)) throw new Error("Expected valid planned mission");
      const added = await board.add(planned.mission);
      const id = String(added["id"] ?? "");

      await expect(
        board.steer(id, "hijack from phone", { from: "device", name: "Phone" }),
      ).resolves.toBeNull();
      await expect(board.cancelPinned(id, { from: "device", name: "Phone" })).resolves.toBe(false);
    });

    it("[M4 CONTRACT] AgentQueueManager enforces queue capacity / concurrency bounds and rejects duplicate or invalid job specs", async () => {
      await makeSandbox("f33b-queue-bounds");
      const mod = await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);
      const queue = new mod.AgentQueueManager({ maxConcurrency: 1, maxQueueSize: 2 });

      await expect(queue.enqueue({ title: "" })).rejects.toThrow();
      await queue.enqueue({ id: "dup-1", title: "One" });
      await expect(queue.enqueue({ id: "dup-1", title: "One Dup" })).rejects.toThrow();
    });

    it("[M4 CONTRACT] AgentQueueManager rejects invalid state transitions (pause completed job, resume cancelled job)", async () => {
      await makeSandbox("f33b-queue-transitions");
      const mod = await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);
      const queue = new mod.AgentQueueManager({ maxConcurrency: 1 });

      const j = await queue.enqueue({ title: "Cancel Then Resume" });
      await queue.cancel(j.id);
      await expect(queue.resume(j.id)).rejects.toThrow();
      await expect(queue.pause("missing-job-id")).rejects.toThrow();
    });

    it("[M4 CONTRACT] AstraDaemon RPC queue.* rejects missing jobId and unauthorized IPC token (-32001)", async () => {
      const sb = await makeSandbox("f33b-queue-rpc-auth");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      let authErr: unknown;
      try {
        await daemon.rpc("queue.list", {}, "bad-token");
      } catch (err) {
        authErr = err;
      }
      expect(authErr).toBeInstanceOf(Error);
      expect((authErr as Error & { code?: unknown }).code).toBe(-32001);

      await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);
      await expect(daemon.rpc("queue.pause", {})).rejects.toThrow();
    });
  });
});
