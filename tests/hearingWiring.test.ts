import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { createHearingTimeline } from "../src/main/hearingTimeline.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const ROOT = process.cwd();
const tempDirs: string[] = [];

afterEach(async () => {
  vi.doUnmock("electron");
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface VoiceIOLike {
  preparePlayback(): Promise<boolean>;
  stopPlayback(fadeOutMs?: number): void;
  dispose(): void;
}
type VoiceIOCtor = new (callbacks: {
  onMicAudio: (samples: Float32Array) => void;
  onSpeakingChange: (speaking: boolean) => void;
  onLevel: (level: number | null) => void;
  onPlaybackStopped?: (s: { at: number }) => void;
}) => VoiceIOLike;

async function loadVoiceIO(): Promise<VoiceIOCtor> {
  const mod = (await import(/* @vite-ignore */ join(ROOT, "src/renderer/src/voice.ts"))) as {
    VoiceIO: VoiceIOCtor;
  };
  return mod.VoiceIO;
}

describe("hearing timeline wiring (silence, ipc, first result)", () => {
  it("the renderer reports when her audio went silent", async () => {
    const VoiceIO = await loadVoiceIO();
    const stops: { at: number }[] = [];
    const io = new VoiceIO({
      onMicAudio: () => undefined,
      onSpeakingChange: () => undefined,
      onLevel: () => undefined,
      onPlaybackStopped: (s) => stops.push(s),
    });
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    io.stopPlayback();
    expect(stops).toHaveLength(1);
    // No worklet: nothing fades, silence is heard at once.
    expect(stops[0]?.at).toBe(1_000_000);
  });

  it("the reported silence is after the fade the worklet was asked for", async () => {
    const VoiceIO = await loadVoiceIO();
    const target = globalThis as Record<string, unknown>;
    const origCtx = target["AudioContext"];
    const origNode = target["AudioWorkletNode"];
    class Node {
      port = { postMessage: () => undefined, onmessage: null as unknown };
      connect() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }
    class Ctx {
      sampleRate = 48_000;
      state = "running";
      currentTime = 1;
      destination = {};
      audioWorklet = { addModule: async () => undefined };
      createAnalyser() {
        return { fftSize: 1024, connect: () => undefined, getFloatTimeDomainData: () => undefined };
      }
      createGain() {
        return { gain: { value: 1 }, connect: () => undefined, disconnect: () => undefined };
      }
      close() {
        return Promise.resolve();
      }
    }
    target["AudioContext"] = Ctx;
    target["AudioWorkletNode"] = Node;
    try {
      const stops: { at: number }[] = [];
      const io = new VoiceIO({
        onMicAudio: () => undefined,
        onSpeakingChange: () => undefined,
        onLevel: () => undefined,
        onPlaybackStopped: (s) => stops.push(s),
      });
      expect(await io.preparePlayback()).toBe(true);
      vi.useFakeTimers();
      vi.setSystemTime(2_000_000);
      io.stopPlayback(25);
      io.stopPlayback(500); // clamped to 50 ms
      expect(stops.map((s) => s.at)).toEqual([2_000_025, 2_000_050]);
      io.dispose();
    } finally {
      target["AudioContext"] = origCtx;
      target["AudioWorkletNode"] = origNode;
    }
  });

  it("the stopped ack and the playback phase reach the controller", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-hearing-wiring-"));
    tempDirs.push(dir);
    const listeners = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    vi.doMock("electron", () => ({
      ipcMain: {
        handle: vi.fn(),
        on: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          listeners.set(channel, listener);
        },
      },
      clipboard: { writeText: vi.fn() },
      dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
      shell: { openExternal: vi.fn() },
    }));
    const { registerDesktopIpc } = await import("../src/main/desktopIpc.ts");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const MAIN = { sender: "main-win" };
    const playbackStopped = vi.fn();
    const ackPlaybackStart = vi.fn();
    registerDesktopIpc({
      config,
      fromMainWindow: (ev) => (ev as unknown) === MAIN,
      appState: () => ({}) as never,
      sendPresence: vi.fn(),
      resetTyped: vi.fn(),
      noteTyped: vi.fn(),
      brain: () => null,
      archive: () => null,
      voice: { playbackStopped, ackPlaybackStart } as never,
      interruptBrain: vi.fn(),
      resizeWindow: vi.fn(),
      setHologramShaderEnabled: vi.fn(),
      setLiveSubtitlesEnabled: vi.fn(),
      openSettings: vi.fn(),
      importModel: vi.fn(async () => undefined),
    });
    const fn = listeners.get("voice:playback-stopped");
    if (!fn) throw new Error("voice:playback-stopped is not registered");
    fn(MAIN, { at: 1234 });
    expect(playbackStopped).toHaveBeenCalledExactlyOnceWith(1234);
    // Dropped: wrong sender, non-number, non-finite, wrong shape.
    fn({ sender: "rogue" }, { at: 5 });
    fn(MAIN, { at: "5" });
    fn(MAIN, { at: Number.NaN });
    fn(MAIN, { at: Infinity });
    fn(MAIN, null);
    fn(MAIN, 7);
    fn(MAIN, {});
    expect(playbackStopped).toHaveBeenCalledTimes(1);

    // The phase is what tells a scheduled chunk from one that started; an unknown one is dropped.
    const ack = listeners.get("voice:playback-ack");
    if (!ack) throw new Error("voice:playback-ack is not registered");
    ack(MAIN, { chunkId: 3, startedAtMs: 10, durationMs: 20, phase: "started" });
    ack(MAIN, { chunkId: 3, startedAtMs: 11, durationMs: 20, phase: "scheduled" });
    ack(MAIN, { chunkId: 3, startedAtMs: 12, durationMs: 20, phase: "bogus" });
    ack({ sender: "rogue" }, { chunkId: 3, startedAtMs: 13, durationMs: 20, phase: "started" });
    expect(ackPlaybackStart.mock.calls.map(([a]) => a)).toEqual([
      { chunkId: 3, startedAtMs: 10, durationMs: 20, phase: "started" },
      { chunkId: 3, startedAtMs: 11, durationMs: 20, phase: "scheduled" },
      { chunkId: 3, startedAtMs: 12, durationMs: 20 },
    ]);
  });

  it("a silence the controller is told about lands on the interruption in the record", async () => {
    vi.doMock("electron", () => ({ app: { getAppPath: () => process.cwd() } }));
    const { createVoiceController } = await import("../src/main/voiceControl.ts");
    const dir = await mkdtemp(join(tmpdir(), "astra-hearing-wiring-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const hearing = createHearingTimeline();
    hearing.begin({ speechEndAt: 1000 });
    hearing.arm();
    hearing.mark("transcript", 1100);
    hearing.interrupted(2000);
    const voice = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => null,
      hearing,
    } as never);
    voice.playbackStopped(2060);
    expect(hearing.latest()?.interruptions[0]?.silentAfterMs).toBe(60);
  });

  it("latestTtfaMs reads the record and index.ts wires it from the same timeline", () => {
    const hearing = createHearingTimeline();
    expect(hearing.latest()?.heardAfterMs ?? null).toBeNull();
    hearing.begin({ speechEndAt: 1000 });
    hearing.arm();
    hearing.mark("transcript", 1100);
    hearing.mark("answerStarted", 1450);
    expect(hearing.latest()?.heardAfterMs ?? null).toBe(450);
    // The getter itself lives in main/index.ts (Electron boot): pin its text.
    const src = readFileSync(join(ROOT, "src/main/index.ts"), "utf8");
    expect(src).toContain("latestTtfaMs: () => hearing.latest()?.heardAfterMs ?? null,");
    expect(src).toMatch(/createVoiceController\(\{\s*hearing,/);
  });

  it("an embedded trace hand-off sets the first result", () => {
    const hearing = createHearingTimeline();
    hearing.begin({ speechEndAt: 1000 });
    hearing.mark("transcript", 1100);
    // The same call index.ts makes inside setTraceForTurn, with a TurnTrace-shaped object.
    hearing.attachTrace({
      at: new Date(1200).toISOString(),
      spoken: true,
      calls: [{ outcome: "done", asked: false, endedAt: 1800 }],
    });
    expect(hearing.latest()?.marks.firstResult).toBe(800);
    const src = readFileSync(join(ROOT, "src/main/index.ts"), "utf8");
    expect(src).toMatch(/traceForTurn = t;\s*if \(t\) hearing\.attachTrace\(t\);/);
  });
});
