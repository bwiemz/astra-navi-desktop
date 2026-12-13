import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import {
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  type FastVoiceCommandResult,
} from "../src/core/fastVoiceCommands.ts";
import { MissionInboxStore, type MissionInboxActionContext } from "../src/core/missionInbox.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { MissionInboxActResult } from "../src/shared/missionInbox.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface MockListenerInternal {
  warm: () => Promise<void>;
  options: { onUtterance: (text: string, sttMs?: number) => void };
}

const PREFIX = /^\[Interrupted mid-sentence at word \d+; user heard: "/;
/** Words that go to the brain: no fast command reads them. */
const FOR_THE_BRAIN = "tell me more about the second option";

/** A listening voice controller in standalone mode whose brain writes down what it is sent. */
async function standaloneVoice(): Promise<{
  controller: ReturnType<typeof createVoiceController>;
  listener: MockListenerInternal;
  sentToBrain: string[];
  fastResults: FastVoiceCommandResult[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-stop-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
  });
  const sentToBrain: string[] = [];
  const fastResults: FastVoiceCommandResult[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({
        send: (text: string) => {
          sentToBrain.push(text);
        },
        interrupt: () => undefined,
      }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
    sendToWindow: () => undefined,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    fastVoice: { onResult: (result) => fastResults.push(result) },
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as MockListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true));
  return { controller, listener, sentToBrain, fastResults };
}

/** She is cut off mid-reply, as a barge-in does: what she had said is kept for his next words. */
async function cutHerOff(controller: ReturnType<typeof createVoiceController>): Promise<void> {
  const speaker = controller.speaker();
  speaker?.say("Here is a long answer about the three options that he will talk over.");
  await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  controller.setSpeakerPlaying(true);
  expect(speaker?.interrupt(Date.now() + 400)).not.toBeNull();
  expect(controller.lastBargeIn()?.heardText.length).toBeGreaterThan(0);
}

describe("what she was saying when he cut in goes with his next words, and only those", () => {
  it("goes with the words that cut her off when the brain answers them", async () => {
    expect(parseFastVoiceCommand(FOR_THE_BRAIN)).toBeNull();
    const { controller, listener, sentToBrain } = await standaloneVoice();
    await cutHerOff(controller);

    listener.options.onUtterance(FOR_THE_BRAIN);
    await vi.waitFor(() => expect(sentToBrain).toHaveLength(1));

    expect(sentToBrain[0]).toMatch(PREFIX);
    expect(sentToBrain[0]).toContain(FOR_THE_BRAIN);
    expect(controller.lastBargeIn()).toBeNull();
  });

  it('is spent by a "stop" answered without the brain, so his next sentence is not sent as an interruption', async () => {
    const { controller, listener, sentToBrain, fastResults } = await standaloneVoice();
    await cutHerOff(controller);

    listener.options.onUtterance("stop");
    await vi.waitFor(() => expect(fastResults).toHaveLength(1));
    const [stopped] = fastResults;
    expect(stopped?.matched && stopped.commandKind).toBe("stop");
    expect(sentToBrain).toEqual([]);
    expect(controller.lastBargeIn()).toBeNull();

    listener.options.onUtterance(FOR_THE_BRAIN);
    await vi.waitFor(() => expect(sentToBrain).toHaveLength(1));
    expect(sentToBrain[0]).toBe(FOR_THE_BRAIN);
  });

  it("is spent by a voice command answered without the brain, as by a fast one", async () => {
    const { controller, listener, sentToBrain } = await standaloneVoice();
    await cutHerOff(controller);

    // "stop listening" is a voice command (dispatchVoiceCommand), not a fast one.
    listener.options.onUtterance("stop listening");
    await vi.waitFor(() => expect(controller.listening()).toBe(false));
    // Listening stops inside the command; the words are marked answered once it returns.
    await vi.waitFor(() => expect(controller.lastBargeIn()).toBeNull());
    expect(sentToBrain).toEqual([]);
  });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A listening desktop attached to her daemon: no brain here, and no Mission Inbox either. */
async function attachedVoice(options: {
  stopAttachedTask: (actionCtx: MissionInboxActionContext) => Promise<MissionInboxActResult>;
  hasPendingApproval?: () => boolean;
}): Promise<{
  listener: MockListenerInternal;
  fastResults: FastVoiceCommandResult[];
  interrupts: () => number;
}> {
  const dir = await tempDir("astra-voice-stop-attached-");
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "never" },
  });
  const fastResults: FastVoiceCommandResult[] = [];
  let interrupts = 0;
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () => null,
    isAttachedToDaemon: () => true,
    onSpokenSend: () => undefined,
    missionInbox: () => null,
    stopAttachedTask: options.stopAttachedTask,
    ...(options.hasPendingApproval ? { hasPendingApproval: options.hasPendingApproval } : {}),
    sendToWindow: () => undefined,
    interruptBrain: () => {
      interrupts += 1;
    },
    rebuildTrayMenu: () => undefined,
    fastVoice: { onResult: (result) => fastResults.push(result) },
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as MockListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true));
  return { listener, fastResults, interrupts: () => interrupts };
}

function replyOf(result: FastVoiceCommandResult | undefined): { reply: string; ok: boolean } {
  if (!result?.matched) throw new Error("expected a matched fast command");
  return { reply: result.reply, ok: result.ok };
}

describe('"stop" said to a desktop attached to her daemon says only what really stopped', () => {
  it("stops the daemon's task through its inbox, credited to his voice, and says so", async () => {
    const root = await tempDir("astra-voice-stop-daemon-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "attached-stop-test-passphrase",
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const inbox = daemon.getMissionInbox();
    if (!inbox) throw new Error("expected the daemon's Mission Inbox");
    await inbox.upsertTask({
      taskId: "task:render",
      title: "Render",
      status: "running",
      source: "desktop",
    });
    const act = vi.spyOn(inbox, "act");
    const handler = daemon.getRegisteredRpcHandler("mission.inbox.act");
    if (!handler) throw new Error("mission.inbox.act is not registered");

    // What `attachedClient.actMissionInbox` sends over the daemon link, minus the socket.
    const { listener, fastResults, interrupts } = await attachedVoice({
      stopAttachedTask: async (actionCtx) =>
        (await handler(
          { action: "stop", ...(actionCtx.source ? { source: actionCtx.source } : {}) },
          { emitEvent: () => undefined },
        )) as MissionInboxActResult,
    });

    listener.options.onUtterance("stop");
    await vi.waitFor(() => expect(fastResults).toHaveLength(1));

    expect(replyOf(fastResults[0])).toEqual({ reply: 'Stopped "Render".', ok: true });
    expect(inbox.snapshot().items.find((item) => item.taskId === "task:render")?.status).toBe(
      "stopped",
    );
    expect(act).toHaveBeenCalledWith({ action: "stop" }, { source: "voice" });
    expect(interrupts()).toBe(1);
  });

  it("says it stopped talking but could not confirm the task when the daemon does not answer", async () => {
    const { listener, fastResults } = await attachedVoice({
      stopAttachedTask: () => Promise.reject(new Error("the daemon link closed")),
    });

    listener.options.onUtterance("stop");
    await vi.waitFor(() => expect(fastResults).toHaveLength(1));

    expect(replyOf(fastResults[0])).toEqual({
      reply: "I've stopped talking, but I couldn't confirm the task stopped.",
      ok: false,
    });
  });

  it("asks the daemon nothing while an approval waits, as where she runs in this process", async () => {
    const stopAttachedTask = vi.fn(() => Promise.reject(new Error("must not be asked")));
    const { listener, fastResults } = await attachedVoice({
      stopAttachedTask,
      hasPendingApproval: () => true,
    });

    listener.options.onUtterance("stop");
    await vi.waitFor(() => expect(fastResults).toHaveLength(1));

    expect(stopAttachedTask).not.toHaveBeenCalled();
  });
});

describe("the fast stop with the task kept elsewhere", () => {
  it("uses the inbox it was given, not the one elsewhere", async () => {
    const dir = await tempDir("astra-voice-stop-local-");
    const inbox = new MissionInboxStore({ file: join(dir, "inbox.json") });
    await inbox.upsertTask({
      taskId: "task:render",
      title: "Render",
      status: "running",
      source: "desktop",
    });
    const stopTaskElsewhere = vi.fn(() => Promise.reject(new Error("must not be asked")));

    const res = await tryHandleFastVoiceCommand("stop", { missionInbox: inbox, stopTaskElsewhere });

    expect(replyOf(res)).toEqual({ reply: 'Stopped "Render".', ok: true });
    expect(stopTaskElsewhere).not.toHaveBeenCalled();
  });

  it("claims no stopped speech on a path that cuts none when the task's keeper does not answer", async () => {
    const res = await tryHandleFastVoiceCommand("stop", {
      stopTaskElsewhere: () => Promise.reject(new Error("the daemon link closed")),
    });

    expect(replyOf(res)).toEqual({ reply: "I couldn't confirm the task stopped.", ok: false });
  });

  it("refuses a phone or a mission as who asked over the daemon link: a client here is the command line", async () => {
    const root = await tempDir("astra-voice-stop-source-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "attached-stop-source-passphrase",
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const inbox = daemon.getMissionInbox();
    const handler = daemon.getRegisteredRpcHandler("mission.inbox.act");
    if (!inbox || !handler) throw new Error("expected the daemon's inbox and its act handler");
    const act = vi.spyOn(inbox, "act");

    for (const source of ["phone", "mission", "desktop", undefined]) {
      await handler(
        { action: "where_were_we", ...(source ? { source } : {}) },
        { emitEvent: () => undefined },
      );
    }

    expect(act.mock.calls.map(([, actionCtx]) => actionCtx?.source)).toEqual([
      "cli",
      "cli",
      "desktop",
      "cli",
    ]);
  });
});
