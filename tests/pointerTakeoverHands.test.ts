import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDefaultWorkspaceWorkflowRuntime } from "../src/core/agentQueue.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigSchema, ConfigStore, type Config } from "../src/core/config.ts";
import {
  classifyControlCommand,
  ControlSeparationController,
  type PointerTakeoverReceipt,
} from "../src/core/controlSeparation.ts";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { detectEnvironment } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { Hands } from "../src/core/hands.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { MissionStep } from "../src/core/missionPlan.ts";
import { stepFingerprint } from "../src/core/missionRules.ts";
import { TOOLS, ToolSequenceGuard, worksHisDesktop } from "../src/core/permissions.ts";
import type { Reach } from "../src/core/reach.ts";
import { Recall } from "../src/core/recall.ts";
import type { McpSemanticBridge } from "../src/core/semanticBridge.ts";
import { HerStore } from "../src/core/store.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { createDaemonWorkflowStepExecutor } from "../src/core/workflowRunner.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import {
  createAgencyMissionHandlers,
  type AgencyMissionController,
} from "../src/daemon/handlers/agencyMissionHandlers.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { must, saveWorkflow, startWorkflowDaemon } from "./helpers/workflowDaemonRig.ts";

/**
 * "Leave my mouse alone" is his: from then on her tools that work his mouse, keyboard or windows
 * are refused, and he is not even asked, until "resume hands", which the lock screen refuses.
 * Her watching, her missions and her other tools go on. The takeover is held in her daemon,
 * where her tools run: the desktop app's voice side tells it, and "resume hands" lets it go.
 */

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

// The window manager is stood in for, so nothing here can reach a real desktop.
const desk = vi.hoisted(() => ({
  desktopLayout: vi.fn(),
  windowAt: vi.fn(),
  actOnWindow: vi.fn(),
  readClipboard: vi.fn(),
  writeClipboard: vi.fn(),
  rehearsing: vi.fn(),
}));
vi.mock("../src/core/desktop.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...desk,
}));

const SCRIPTS = "/tmp/astra-takeover-test-scripts";
const OWN = ["astra-navi-desktop"];
/** An app id no computer has: `open_app` fails on it without starting anything. */
const NO_SUCH_APP = "astra-takeover-test-no-such-app.desktop";
const MOUSE_TAKEN = /^Not done\. .* has taken the mouse and keyboard back/;

const editor: WindowDetail = {
  id: "{editor}",
  app: "org.kde.kate",
  title: "notes.txt — Kate",
  active: true,
  minimized: false,
  pid: 4242,
  fullScreen: false,
  dialog: false,
  order: 5,
  x: 100,
  y: 100,
  width: 800,
  height: 600,
};

function standInHands() {
  return {
    controls: vi.fn(() =>
      Promise.resolve({ window: editor.title, controls: [], more: 0, text: [] }),
    ),
    press: vi.fn(() => Promise.resolve()),
    fill: vi.fn(() => Promise.resolve()),
    pointer: vi.fn(() => Promise.resolve()),
    scroll: vi.fn(() => Promise.resolve()),
    keys: vi.fn(() => Promise.resolve()),
  };
}

const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  for (const stub of Object.values(desk)) stub.mockReset();
  desk.desktopLayout.mockResolvedValue({ windows: [editor], width: 2000, height: 1000 });
  desk.actOnWindow.mockResolvedValue(true);
  desk.rehearsing.mockReturnValue(false);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  vi.restoreAllMocks();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("which of her tools a takeover holds back", () => {
  it("those that work his mouse, keyboard or windows; not those that only look, nor her other work", () => {
    const held: [string, Record<string, unknown>][] = [
      [TOOLS.operate, { action: "click", name: "Save" }],
      [TOOLS.operate, { action: "type", text: "hi" }],
      [TOOLS.operate, { action: "key", keys: "enter" }],
      [TOOLS.operate, { action: "press", name: "Save" }],
      [TOOLS.operate, { action: "fill", name: "Find", text: "x" }],
      [TOOLS.operate, { action: "scroll" }],
      [TOOLS.windows, { action: "focus", window: "Kate" }],
      [TOOLS.windows, { action: "close", window: "Kate" }],
      [TOOLS.arrangeWindows, {}],
      [TOOLS.openApp, { id: "org.kde.kate.desktop" }],
      [TOOLS.open, { target: "/tmp/notes.txt" }],
      [TOOLS.lockScreen, {}],
    ];
    for (const [tool, input] of held) {
      expect(worksHisDesktop(tool, input), `${tool} ${JSON.stringify(input)}`).toBe(true);
    }
    const free: [string, Record<string, unknown>][] = [
      [TOOLS.operate, { action: "controls" }],
      [TOOLS.windows, { action: "list" }],
      [TOOLS.lookAtScreen, {}],
      [TOOLS.remember, { kind: "fact", text: "x" }],
      [TOOLS.writeFile, { path: "/tmp/x", content: "x" }],
      [TOOLS.calculate, { expression: "2+2" }],
      [TOOLS.keepWatch, {}],
    ];
    for (const [tool, input] of free) {
      expect(worksHisDesktop(tool, input), `${tool} ${JSON.stringify(input)}`).toBe(false);
    }
  });

  it("her hands tool refuses each action that works the window before he is asked, and still reads controls", async () => {
    const hands = standInHands();
    const asked: string[] = [];
    let steps = 0;
    const host: ToolHost = {
      policy: () => ({
        workspace: SCRIPTS,
        home: SCRIPTS,
        windows: async () => ((await desk.desktopLayout(SCRIPTS)) as DesktopLayout).windows,
        ownApps: OWN,
        pointerTakenOver: true,
      }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      audit: () => undefined,
      ask: (request) => {
        asked.push(request.title);
        return Promise.resolve(false);
      },
      step: () => (steps += 1),
    };
    const tools = createHandsTools(host, {
      hands: hands as unknown as Hands,
      scriptDir: SCRIPTS,
      ownApps: OWN,
    });
    const operate = (input: Record<string, unknown>): Promise<string> =>
      (tools[TOOLS.operate]?.handler as (i: Record<string, unknown>) => Promise<unknown>)(
        input,
      ).then(String);

    for (const input of [
      { action: "press", window: "kate", name: "Save" },
      { action: "type", window: "kate", text: "hello" },
      { action: "key", window: "kate", keys: "enter" },
      { action: "click", window: "kate", name: "Edit" },
      { action: "scroll", window: "kate" },
      { action: "fill", window: "kate", name: "Find", text: "x" },
    ]) {
      const result = await operate(input);
      expect(result, input.action).toMatch(MOUSE_TAKEN);
      expect(result).toContain('saying "resume hands"');
    }
    expect(asked).toEqual([]);
    for (const stub of Object.values(hands)) expect(stub).not.toHaveBeenCalled();
    expect(desk.actOnWindow).not.toHaveBeenCalled();

    // Reading the controls only looks: it goes on to be put to him, as it always is.
    expect(await operate({ action: "controls", window: "kate" })).not.toMatch(MOUSE_TAKEN);
    expect(asked).toHaveLength(1);
  });
});

const offlineEmbedder: Embedder = {
  embed: () => Promise.reject(new Error("offline")),
} as unknown as Embedder;

type ToolFns = Record<string, { handler: (p: unknown) => Promise<unknown> }>;

/**
 * A real Brain with her hands in programs, a stand-in model running `script` with the tools her
 * turn offers, and `takenOver` as her daemon's takeover. `onAsk` sees each question first.
 */
async function brainWithHands(
  script: (tools: ToolFns) => Promise<string>,
  state: { takenOver: boolean },
  onAsk: (event: Extract<BrainEvent, { type: "permission" }>, brain: Brain) => void,
): Promise<{ brain: Brain; hands: ReturnType<typeof standInHands>; asked: string[] }> {
  const dataDir = join(await tempDir("astra-takeover-brain-"), "data");
  await mkdir(dataDir, { recursive: true });
  const config = new ConfigStore(join(dataDir, "config.json"));
  await config.load();
  await config.update({ hands: { ...config.value.hands, inPrograms: true } });
  const store = new HerStore(join(dataDir, "her.db"));
  const memory = new MemoryStore(join(dataDir, "memory.json"), store);
  await memory.load();
  const policy = new ExclusionPolicy({ home: dataDir, dataDir });
  const engine = new LocalEngine({
    modelsDir: join(dataDir, "models"),
    choice: "small",
    contextSize: 8192,
    idleUnloadMs: 0,
    exclusionPolicy: policy,
    providerConfigs: () => config.value.providers,
    onStatus: () => undefined,
  });
  let history: unknown[] = [];
  const session = {
    getChatHistory: () => history as never,
    setChatHistory: (items: unknown[]) => {
      history = [...items];
    },
    prompt: async (
      _text: string,
      opts: { functions?: ToolFns; onTextChunk?: (c: string) => void },
    ) => {
      const reply = await script(opts.functions ?? {});
      opts.onTextChunk?.(reply);
      return reply;
    },
    decide: async () => ({ claimed: { value: 0 } }),
    dispose: () => undefined,
  };
  engine.session = async () => session as never;
  engine.getHistory = () => history as never;
  engine.setHistory = (items) => {
    history = [...items];
  };
  const hands = standInHands();
  const asked: string[] = [];
  const brain: Brain = new Brain({
    config,
    memory,
    recall: new Recall(memory, offlineEmbedder, store),
    environment: await detectEnvironment(dataDir),
    engine,
    historyFile: join(dataDir, "history.json"),
    exclusionPolicy: policy,
    canPromptOffMachineConsent: false,
    hands: {
      hands: hands as unknown as Hands,
      scriptDir: SCRIPTS,
      ownApps: OWN,
      // A way to act that her router accepts (in the app, her eyes are one); it is never reached.
      mcpBridge: {} as unknown as McpSemanticBridge,
    },
    // Her window tools, on the stand-in window manager above.
    desktop: { scriptDir: SCRIPTS, ownApps: OWN },
    isPointerTakenOver: () => state.takenOver,
    emit: (event) => {
      if (event.type !== "permission") return;
      asked.push(event.request.title);
      onAsk(event, brain);
    },
  });
  cleanups.push(async () => {
    await brain.dispose();
    store.close();
  });
  return { brain, hands, asked };
}

describe("her brain, while her daemon holds his takeover", () => {
  it("refuses her hands without asking him, and her other work goes on", async () => {
    const state = { takenOver: true };
    const results: string[] = [];
    const { brain, hands, asked } = await brainWithHands(
      async (tools) => {
        results.push(
          String(
            await tools[TOOLS.operate]?.handler({ action: "press", window: "kate", name: "Save" }),
          ),
        );
        results.push(String(await tools[TOOLS.calculate]?.handler({ expression: "2+2" })));
        return "[[neutral]] Done.";
      },
      state,
      (event, b) => b.answerPermission(event.request.id, "deny"),
    );

    expect(brain.send("Press Save in Kate, and what is 2+2?")).toBe(true);
    await brain.whenIdle();

    expect(results[0]).toMatch(MOUSE_TAKEN);
    expect(results[1]).toContain("4");
    expect(asked).toEqual([]);
    for (const stub of Object.values(hands)) expect(stub).not.toHaveBeenCalled();
  });

  it("a takeover that comes while he is being asked stops the call once he answers, whatever the tool", async () => {
    for (const call of [
      { tool: TOOLS.operate, input: { action: "press", window: "kate", name: "Save" } },
      { tool: TOOLS.windows, input: { action: "close", window: "Kate" } },
    ]) {
      const state = { takenOver: false };
      const results: string[] = [];
      const { brain, hands, asked } = await brainWithHands(
        async (tools) => {
          results.push(String(await tools[call.tool]?.handler(call.input)));
          return "[[neutral]] Done.";
        },
        state,
        // He says "leave my mouse alone" while her question is up; the yes arrives after it.
        (event, b) => {
          state.takenOver = true;
          b.answerPermission(event.request.id, "allow");
        },
      );

      expect(brain.send("Do it")).toBe(true);
      await brain.whenIdle();

      expect(asked, call.tool).toHaveLength(1);
      expect(results[0], call.tool).toMatch(MOUSE_TAKEN);
      for (const stub of Object.values(hands)) expect(stub).not.toHaveBeenCalled();
      expect(desk.actOnWindow).not.toHaveBeenCalled();
    }
  });

  it("a takeover that comes after his yes, as her hand is about to act, still stops it", async () => {
    const state = { takenOver: false };
    let answered = false;
    // The window is looked up again right before the input goes out: he takes the mouse then.
    desk.desktopLayout.mockImplementation(() => {
      if (answered) state.takenOver = true;
      return Promise.resolve({ windows: [editor], width: 2000, height: 1000 });
    });
    const results: string[] = [];
    const { brain, hands, asked } = await brainWithHands(
      async (tools) => {
        results.push(
          String(
            await tools[TOOLS.operate]?.handler({ action: "press", window: "kate", name: "Save" }),
          ),
        );
        return "[[neutral]] Done.";
      },
      state,
      (event, b) => {
        answered = true;
        b.answerPermission(event.request.id, "allow");
      },
    );

    expect(brain.send("Press Save in Kate")).toBe(true);
    await brain.whenIdle();

    expect(asked).toHaveLength(1);
    expect(state.takenOver).toBe(true);
    expect(results[0]).toMatch(/^That failed: .*desktop input is blocked/);
    expect(hands.press).not.toHaveBeenCalled();
    expect(hands.pointer).not.toHaveBeenCalled();
  });
});

async function startDaemon(): Promise<{
  daemon: AstraDaemon;
  rpc: (name: string, params?: Record<string, unknown>) => Promise<unknown>;
}> {
  const dataDir = await tempDir("astra-takeover-daemon-");
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return {
    daemon,
    rpc: async (name, params = {}) => {
      const handler = daemon.getRegisteredRpcHandler(name);
      if (!handler) throw new Error(`${name} is not registered`);
      return handler(params, { emitEvent: () => undefined });
    },
  };
}

/** One turn on the daemon where her model opens an app; every question is answered no. */
async function openAppTurn(
  daemon: AstraDaemon,
  rpc: (name: string, params?: Record<string, unknown>) => Promise<unknown>,
) {
  const { toolResults } = useScriptedLocalModel(daemon, (text) =>
    text.includes("open the app") ? [{ name: TOOLS.openApp, params: { id: NO_SUCH_APP } }] : [],
  );
  const asked: string[] = [];
  await daemon.sendChat({ taskId: "default", text: "Please open the app." }, (event, params) => {
    const ev = params as BrainEvent;
    if (event !== "brain:event" || ev.type !== "permission") return;
    asked.push(ev.request.title);
    void rpc("permission.answer", { id: ev.request.id, decision: "deny" });
  });
  return { result: toolResults[0] ?? "", asked };
}

describe("her daemon holds his takeover", () => {
  it(
    "while it is held, her desktop tools are refused without asking, and her hands-off switch is untouched",
    async () => {
      const { daemon, rpc } = await startDaemon();
      expect(await rpc("pointerTakeover.set", { active: true })).toEqual({
        ok: true,
        takenOver: true,
      });

      const { result, asked } = await openAppTurn(daemon, rpc);
      expect(result).toMatch(MOUSE_TAKEN);
      expect(asked).toEqual([]);
      // Only her tools stop: watching and the rest of "Hands off the controls" are not switched.
      expect(daemon.getConfigStore().value.handsOff).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "it is not let go from behind the lock screen, and is once the screen is unlocked",
    async () => {
      const { daemon, rpc } = await startDaemon();
      await rpc("pointerTakeover.set", { active: true });

      await rpc("screenLock.set", { locked: true });
      expect(await rpc("pointerTakeover.set", { active: false })).toEqual({
        ok: false,
        takenOver: true,
      });
      expect(daemon.isPointerTakenOver()).toBe(true);

      await rpc("screenLock.set", { locked: false });
      expect(await rpc("pointerTakeover.set", { active: false })).toEqual({
        ok: true,
        takenOver: false,
      });
      expect(daemon.isPointerTakenOver()).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "the desktop app running her daemon itself cannot let it go from behind the lock screen either",
    async () => {
      const { daemon, rpc } = await startDaemon();
      expect(daemon.setPointerTakeover(true)).toEqual({ ok: true, takenOver: true });

      await rpc("screenLock.set", { locked: true });
      expect(daemon.setPointerTakeover(false)).toEqual({ ok: false, takenOver: true });
      expect(daemon.isPointerTakenOver()).toBe(true);

      await rpc("screenLock.set", { locked: false });
      expect(daemon.setPointerTakeover(false)).toEqual({ ok: true, takenOver: false });
    },
    testLimit(30_000),
  );

  it(
    "the desktop app attached to her daemon holds and lets go of it over the link",
    async () => {
      const root = await tempDir("astra-takeover-attached-");
      const socketPath = join(root, "daemon.sock");
      const tokenFile = join(root, "daemon.token");
      const daemon = new AstraDaemon({
        dataDirOverride: join(root, "data"),
        socketPath,
        tokenFile,
        startIpcServer: true,
        skipBackgroundTimers: true,
      });
      cleanups.push(() => daemon.stop());
      await daemon.start();
      const client = new AttachedDaemonClient({ socketPath, tokenFile });
      cleanups.push(async () => {
        await client.detach();
      });
      await client.connectAndVerify();

      await expect(client.setPointerTakeover(true)).resolves.toEqual({
        ok: true,
        takenOver: true,
      });
      expect(daemon.isPointerTakenOver()).toBe(true);
      await expect(client.setPointerTakeover(false)).resolves.toEqual({
        ok: true,
        takenOver: false,
      });
      expect(daemon.isPointerTakenOver()).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    'her hands given back the daemon\'s own way ("resume hands" from the phone) end it too',
    async () => {
      const { daemon, rpc } = await startDaemon();
      daemon.setPointerTakeover(true);
      await rpc("handsOff.set", { off: false });
      expect(daemon.isPointerTakenOver()).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "a workflow run in the background stops at his desktop as well",
    async () => {
      const rig = await startWorkflowDaemon(cleanups, { onAskUserStep: async () => true });
      const wf = await saveWorkflow(rig.recorder, "Open an app", [
        { id: "open", tool: TOOLS.openApp, args: { id: NO_SUCH_APP } },
      ]);
      const runtime = must(getDefaultWorkspaceWorkflowRuntime(), "workflow runtime");
      rig.daemon.setPointerTakeover(true);

      const res = await runtime.workflows.run(wf.id);
      expect(JSON.stringify(res)).toContain("has taken the mouse and keyboard back");
    },
    testLimit(30_000),
  );

  it(
    "a workflow step planned before his takeover, and run after it (say, once he said yes), still stops",
    async () => {
      const rig = await startWorkflowDaemon(cleanups, { onAskUserStep: async () => true });
      const wf = await saveWorkflow(rig.recorder, "Open an app", [
        { id: "open", tool: TOOLS.openApp, args: { id: NO_SUCH_APP } },
      ]);
      const step = must(wf.steps[0], "the step");
      const exec = createDaemonWorkflowStepExecutor(rig.daemon);
      // The rules the step was planned under, from before he took the mouse.
      const planned = { workspace: rig.workspaceDir };
      rig.daemon.setPointerTakeover(true);

      const res = await exec({
        workflow: wf,
        step,
        renderedArgs: step.args,
        params: {},
        dryRun: false,
        stepIndex: 0,
        policyContext: planned,
      });
      expect(res.ok).toBe(false);
      expect(JSON.stringify(res)).toContain("has taken the mouse and keyboard back");
    },
    testLimit(30_000),
  );
});

/** A mission step that presses keys in his programs, already given his yes. */
function approvedPressStep(): MissionStep {
  const step: MissionStep = {
    title: "Save the file",
    where: "here",
    whereName: "this PC",
    kind: "operate",
    command: 'operate press keys="ctrl+s"',
    toolCall: { kind: "operate", tool: "press", args: { keys: "ctrl+s" } },
    state: "running",
    retries: 0,
    tried: 0,
    output: "",
    approved: null,
    finishedAt: null,
  };
  const print = stepFingerprint(step, []);
  return { ...step, approved: { at: new Date().toISOString(), by: { from: "pc" }, print } };
}

/** Her mission steps, with her hands in programs switched on and a stand-in for his keyboard. */
async function missionSteps(takenOver: { value: boolean }) {
  const config = makeConfigStore();
  await config.update({ hands: { ...config.value.hands, inPrograms: true } });
  const keys = vi.fn(async () => undefined);
  const reach = { hands: { keys } } as unknown as Reach;
  const steps = createAgencyMissionHandlers({
    config,
    getWorkspaceDir: () => SCRIPTS,
    getHomeDir: () => SCRIPTS,
    getPrivateDirs: () => [],
    getBrain: () => null,
    getEngine: () => null,
    getModelRouter: () => null,
    getOfflineCoordinator: () => null,
    getGameWatch: () => null,
    getAntiCheatGuard: () => null,
    getMcpHub: () => null,
    getBackgroundBrowserHands: () => null,
    getSemanticBridgeStack: () => null,
    getIdeBridgeServer: () => null,
    getReach: () => reach,
    // Next's carry-on queue (absent here: mission steps never start one).
    getAgentQueue: () => null,
    getBoard: () => null,
    getMissions: () => null,
    getApprovalDesk: () => null,
    getMissionInbox: () => null,
    getGuidedCoach: () => null,
    getTacticalOfficer: () => null,
    getTacticalOfficerStatus: () => ({}) as never,
    syncTacticalOfficerFromConfig: async () => ({}) as never,
    getWindowsAgentPlatform: () => null,
    getWindowsAgentPlatformStatus: () => ({}) as never,
    syncWindowsAgentPlatformFromConfig: async () => ({}) as never,
    getIpcServer: () => null,
    deferRemoteMcpWhileOffline: async () => undefined,
    sendChat: async () => ({ reply: "" }),
    sequenceGuard: new ToolSequenceGuard(),
    syncingRecoveryIds: new Set(),
    isPointerTakenOver: () => takenOver.value,
  });
  return { steps, keys };
}

describe("her missions, while he has the mouse", () => {
  it("a step that would press his keys is refused before he is asked, and is asked about once he lets go", async () => {
    const takenOver = { value: true };
    const { steps } = await missionSteps(takenOver);

    const held = await steps.judgeHybridMissionStep(approvedPressStep());
    expect(held.decision).toBe("refuse");
    expect(JSON.stringify(held)).toContain("taken the mouse and keyboard back");

    // Her other mission work goes on: reading a page in her own browser is not his mouse.
    const read: MissionStep = {
      ...approvedPressStep(),
      kind: "browser",
      command: "browser read",
      toolCall: { kind: "browser", tool: "read", args: {} },
      approved: null,
    };
    expect((await steps.judgeHybridMissionStep(read)).decision).toBe("allow");

    takenOver.value = false;
    expect((await steps.judgeHybridMissionStep(approvedPressStep())).decision).toBe("ask");
  });

  it("a mission already running when he takes the mouse does not press his keys, even with his yes", async () => {
    const takenOver = { value: true };
    const { steps, keys } = await missionSteps(takenOver);

    const held = await steps.runHybridMissionStep(
      approvedPressStep(),
      new AbortController().signal,
    );
    expect(held.ok).toBe(false);
    expect(held.output).toContain("taken the mouse and keyboard back");
    expect(keys).not.toHaveBeenCalled();

    // Once he has let go, the same step with the same yes presses the keys.
    takenOver.value = false;
    const freed = await steps.runHybridMissionStep(
      approvedPressStep(),
      new AbortController().signal,
    );
    expect(freed.ok).toBe(true);
    expect(keys).toHaveBeenCalledWith(["ctrl", "s"], 1, undefined);
  });

  it(
    "her daemon's missions read the takeover her daemon holds",
    async () => {
      const { daemon, rpc } = await startDaemon();
      const steps = (daemon as unknown as { agencyMission: AgencyMissionController }).agencyMission;
      await rpc("pointerTakeover.set", { active: true });

      const judged = await steps.judgeHybridMissionStep(approvedPressStep());
      expect(judged.decision).toBe("refuse");
      expect(JSON.stringify(judged)).toContain("taken the mouse and keyboard back");
      const ran = await steps.runHybridMissionStep(
        approvedPressStep(),
        new AbortController().signal,
      );
      expect(ran.output).toContain("taken the mouse and keyboard back");

      // Let go, the step goes on to its own reasons (this daemon has no hands to press with).
      await rpc("pointerTakeover.set", { active: false });
      const freed = await steps.runHybridMissionStep(
        approvedPressStep(),
        new AbortController().signal,
      );
      expect(freed.output).toBe("Desktop hands are unavailable or disabled in Settings.");
    },
    testLimit(30_000),
  );
});

describe("a daemon that restarted while he had the mouse", () => {
  const HEALTHY = {
    ok: true,
    pid: process.pid,
    startedAt: null,
    uptimeMs: 1,
    safeMode: false,
    offline: null,
    subsystems: {},
  };

  it(
    "is told again by the attached desktop app, and is told nothing once her hands were given back",
    async () => {
      const root = await tempDir("astra-takeover-restart-");
      const socketPath = join(root, "daemon.sock");
      const tokenFile = join(root, "daemon.token");
      // A stand-in daemon that remembers nothing across a restart, and may refuse a release.
      const daemon = { held: false, told: [] as boolean[], refuseRelease: false };
      const make = (): DaemonIpcServer =>
        new DaemonIpcServer({
          socketPath,
          tokenFile,
          handlers: {
            health: () => HEALTHY,
            ping: () => ({ ok: true }),
            "pointerTakeover.set": (params) => {
              const active = params["active"] === true;
              daemon.told.push(active);
              if (!active && daemon.refuseRelease) return { ok: false, takenOver: daemon.held };
              daemon.held = active;
              return { ok: true, takenOver: daemon.held };
            },
          },
        });
      let server = make();
      await server.start();
      cleanups.push(() => server.stop());
      let ipc: DaemonIpcClient | undefined;
      const client = new AttachedDaemonClient({
        socketPath,
        tokenFile,
        createClient: (options) => (ipc = new DaemonIpcClient(options)),
      });
      cleanups.push(async () => {
        await client.detach();
      });
      await client.connectAndVerify();
      const restart = async (): Promise<void> => {
        await server.stop();
        daemon.held = false;
        daemon.told = [];
        server = make();
        await server.start();
        await vi.waitFor(() => expect(ipc?.isConnected()).toBe(false), { timeout: 5_000 });
      };

      await client.setPointerTakeover(true);
      await restart();
      // The next call opens a new connection; the hold goes ahead of it.
      await client.call("ping");
      expect(daemon.told).toEqual([true]);
      expect(daemon.held).toBe(true);

      // A release the daemon refused (the lock screen) leaves it held, so it is told again too.
      daemon.refuseRelease = true;
      await expect(client.setPointerTakeover(false)).resolves.toEqual({
        ok: false,
        takenOver: true,
      });
      daemon.refuseRelease = false;
      await restart();
      await client.call("ping");
      expect(daemon.held).toBe(true);

      await client.setPointerTakeover(false);
      await restart();
      await client.call("ping");
      expect(daemon.told).toEqual([]);
      expect(daemon.held).toBe(false);
    },
    testLimit(30_000),
  );
});

/** The settings the voice side sees. */
function makeConfigStore(): ConfigStore {
  const base = ConfigSchema.parse({});
  let value: Config = {
    ...base,
    voice: { ...base.voice, needsName: false, alwaysListening: false, speak: "never" },
  };
  return {
    get value() {
      return value;
    },
    update: async (patch: Partial<Config>) => {
      value = { ...value, ...patch, voice: { ...value.voice, ...(patch.voice ?? {}) } };
      return value;
    },
  } as unknown as ConfigStore;
}

function silentVoiceBackend(): VoiceBackend {
  return {
    kind: "onnx-cpu",
    label: "Silent stand-in",
    supports: () => true,
    warm: async () => undefined,
    synthesize: async () => ({ samples: new Float32Array(160), sampleRate: 16_000 }),
    async *synthesizeStream(text: string) {
      yield { chunkIndex: 0, text, samples: new Float32Array(160), sampleRate: 16_000 };
    },
    rest: async () => undefined,
    dispose: async () => undefined,
  };
}

/**
 * The app's voice controller wired as main/index.ts wires it: one control-separation controller
 * that gives her hands back when the takeover ends, a hands-off switch that refuses "resume hands"
 * while the PC is locked and tells the controller, and `holdHands` reaching her daemon (here, a
 * stand-in that holds the takeover, or answers that it could not).
 */
async function hearing(options: { daemonHolds?: boolean; noDaemon?: boolean } = {}): Promise<{
  config: ConfigStore;
  sep: ControlSeparationController;
  daemon: { takenOver: boolean; asked: boolean[] };
  lock: (locked: boolean) => void;
  say: (words: string) => void;
  lastReceipt: () => PointerTakeoverReceipt | null;
  shown: { type: string; message?: string }[];
}> {
  const config = makeConfigStore();
  const shown: { type: string; message?: string }[] = [];
  const daemon = { takenOver: false, asked: [] as boolean[] };
  const holdHands = (held: boolean): boolean => {
    daemon.asked.push(held);
    if (options.daemonHolds === false) return false;
    daemon.takenOver = held;
    return true;
  };
  const sep = new ControlSeparationController({
    isHandsOff: () => config.value.handsOff,
    releaseHands: () => holdHands(false),
  });
  let screenLocked = false;
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () => null,
    sendToWindow: (channel: string, payload: unknown) => {
      if (channel === "voice:event") shown.push(payload as { type: string; message?: string });
    },
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    isScreenLocked: () => screenLocked,
    voiceCommandHandlers: {
      setHandsOff: (enabled: boolean) => {
        if (screenLocked && !enabled) return;
        sep.onHandsOff(enabled);
        return config.update({ handsOff: enabled });
      },
    },
    ...(options.noDaemon === true ? {} : { holdHands }),
    controlSeparation: () => sep,
    createBackendOverride: () => silentVoiceBackend(),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as {
    warm: () => Promise<void>;
    options: { onUtterance: (text: string) => void };
  };
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true));
  return {
    config,
    sep,
    daemon,
    lock: (locked) => {
      screenLocked = locked;
    },
    say: (words) => listener.options.onUtterance(words),
    lastReceipt: () => {
      const receipt = controller.lastControlReceipt();
      return receipt?.command === "pointer_takeover" ? receipt : null;
    },
    shown,
  };
}

describe("the desktop app hears the takeover and tells her daemon", () => {
  it("'leave my mouse alone' has her daemon hold her hands, and leaves her hands-off switch alone", async () => {
    const { config, sep, daemon, say, lastReceipt, shown } = await hearing();

    say("Leave my mouse alone and keep watching quietly while I play");
    await vi.waitFor(() => expect(lastReceipt()).not.toBeNull());

    expect(daemon.asked).toEqual([true]);
    expect(daemon.takenOver).toBe(true);
    expect(lastReceipt()?.handsStopped).toBe(true);
    expect(sep.isPointerTakeoverActive()).toBe(true);
    expect(config.value.handsOff).toBe(false);
    expect(shown.filter((event) => event.type === "error")).toEqual([]);
  });

  it("when her daemon could not hold it, the receipt does not say her hands stopped, and he is told", async () => {
    const refused = await hearing({ daemonHolds: false });
    refused.say("Leave my mouse alone");
    await vi.waitFor(() => expect(refused.lastReceipt()).not.toBeNull());
    expect(refused.daemon.asked).toEqual([true]);
    expect(refused.lastReceipt()?.handsStopped).toBe(false);
    const told = refused.shown.filter((event) => event.type === "error");
    expect(told).toHaveLength(1);
    expect(told[0]?.message).toMatch(/could not hold her hands back/);
    expect(told[0]?.message).toContain("Hands off the controls");

    // With no daemon to tell (no hold was offered), there is nothing to fail, and nothing is said.
    const alone = await hearing({ noDaemon: true });
    alone.say("Leave my mouse alone");
    await vi.waitFor(() => expect(alone.lastReceipt()).not.toBeNull());
    expect(alone.lastReceipt()?.handsStopped).toBe(false);
    expect(alone.shown.filter((event) => event.type === "error")).toEqual([]);
  });

  it("'resume hands' ends the takeover and has her daemon give her hands back", async () => {
    const { sep, daemon, say, lastReceipt } = await hearing();
    say("Hands off my mouse");
    await vi.waitFor(() => expect(lastReceipt()).not.toBeNull());

    say("resume hands");
    await vi.waitFor(() => expect(daemon.takenOver).toBe(false));
    expect(daemon.asked).toEqual([true, false]);
    expect(sep.isPointerTakeoverActive()).toBe(false);
  });

  it("while the PC is locked, 'resume hands' is refused and her daemon keeps holding", async () => {
    const { sep, daemon, say, lock, lastReceipt } = await hearing();
    say("Leave my mouse alone");
    await vi.waitFor(() => expect(lastReceipt()).not.toBeNull());

    lock(true);
    say("resume hands");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(daemon.asked).toEqual([true]);
    expect(daemon.takenOver).toBe(true);
    expect(sep.isPointerTakeoverActive()).toBe(true);
  });
});

describe("the takeover receipt says only what happened", () => {
  it("with no way to hold her hands, it says they were not stopped", async () => {
    const sep = new ControlSeparationController();
    const receipt = await sep.pointerTakeover("explicit_api");
    expect(receipt.handsStopped).toBe(false);
    expect(sep.isPointerTakeoverActive()).toBe(true);
  });

  it("her hands are held once the takeover has taken hold, and only a hold that took counts", async () => {
    const sep = new ControlSeparationController();
    const latchedWhenStopped: boolean[] = [];
    const stopped = await sep.pointerTakeover("explicit_api", {
      stopHands: () => {
        latchedWhenStopped.push(sep.isPointerTakeoverActive());
        return true;
      },
    });
    expect(latchedWhenStopped).toEqual([true]);
    expect(stopped.handsStopped).toBe(true);

    const notTaken = await sep.pointerTakeover("explicit_api", { stopHands: async () => false });
    expect(notTaken.handsStopped).toBe(false);
  });

  it("a slow hold does not keep her talking: she goes quiet first, and the receipt waits for the hold", async () => {
    const stopTtsAudio = vi.fn();
    const sep = new ControlSeparationController({ stopTtsAudio });
    let hold: (took: boolean) => void = () => undefined;
    const receipt = sep.pointerTakeover("voice_command", {
      alsoSilenceVoice: true,
      stopHands: () =>
        new Promise<boolean>((resolve) => {
          hold = resolve;
        }),
    });
    await vi.waitFor(() => expect(stopTtsAudio).toHaveBeenCalledTimes(1));
    hold(true);
    expect((await receipt).handsStopped).toBe(true);
  });

  it("a hold that fails leaves the takeover on and says her hands were not stopped", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sep = new ControlSeparationController();
    const receipt = await sep.pointerTakeover("explicit_api", {
      stopHands: () => Promise.reject(new Error("her daemon did not answer")),
    });
    expect(receipt.handsStopped).toBe(false);
    expect(sep.isPointerTakeoverActive()).toBe(true);
  });

  it("her hands given back end a takeover and are let go where held, even after a restart forgot it", async () => {
    const released: string[] = [];
    const sep = new ControlSeparationController({
      releaseHands: () => {
        released.push("released");
      },
    });
    await sep.pointerTakeover("explicit_api");
    sep.onHandsOff(true);
    expect(sep.isPointerTakeoverActive()).toBe(true);
    expect(released).toEqual([]);

    sep.onHandsOff(false);
    expect(sep.isPointerTakeoverActive()).toBe(false);
    await vi.waitFor(() => expect(released).toEqual(["released"]));

    // A desktop app started anew remembers no takeover; her daemon may still hold one.
    const fresh = new ControlSeparationController({
      releaseHands: () => {
        released.push("released again");
      },
    });
    fresh.onHandsOff(false);
    await vi.waitFor(() => expect(released).toEqual(["released", "released again"]));
  });

  it("a failure to let her hands go is told, not thrown", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sep = new ControlSeparationController({
      releaseHands: () => Promise.reject(new Error("her daemon did not answer")),
    });
    expect(() => sep.onHandsOff(false)).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  });
});

describe("what counts as a takeover", () => {
  it("his words for taking the mouse or keyboard back are a takeover", () => {
    for (const words of [
      "Leave my mouse alone",
      "Hands off my keyboard",
      "Don't touch my mouse",
      "Stop clicking",
      "Let me take over",
      "I've got the mouse",
    ]) {
      expect(classifyControlCommand(words)?.kind, words).toBe("pointer_takeover");
    }
  });

  it("a sentence that only mentions his mouse, or a plain 'I've got it', is not: it would hold her hands back", () => {
    for (const words of [
      "Move my mouse to the close button",
      "My mouse is lagging again",
      "I've got it, thanks",
      "I have got it working now",
    ]) {
      expect(classifyControlCommand(words)?.kind, words).not.toBe("pointer_takeover");
    }
  });
});

describe("the desktop app's main process wiring (src/main/index.ts)", () => {
  it("hands its voice side the hold, gives her hands back through it, and tells whichever daemon it has", async () => {
    const src = await readFile(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    expect(src).toContain("releaseHands: () => holdHands(false),");
    const voiceDeps = src.slice(src.indexOf("createVoiceController({"));
    expect(voiceDeps.slice(0, voiceDeps.indexOf("\n});"))).toMatch(/\n {2}holdHands,\n/);
    const start = src.indexOf("async function holdHands(held: boolean): Promise<boolean> {");
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).toContain("await attachedClient.setPointerTakeover(held)");
    expect(body).toContain("daemon.setPointerTakeover(held)");
    // Both ways count only a hold her daemon really took.
    expect(body.match(/answer\.ok && answer\.takenOver === held/g)).toHaveLength(2);
  });
});
