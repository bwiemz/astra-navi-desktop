import { X509Certificate } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { HardwareProfile } from "../src/core/hardwareTuner.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { GIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import {
  bridgeNativeMediaStateToCallHushing,
  CallHushingMonitor,
  createNativeSubstrateCallProbe,
  LinuxPactlCallProbe,
  NativeSubstrateCallProbe,
  parsePactlSourceOutputs,
} from "../src/core/voice/callHushing.ts";
import { DaemonVoice } from "../src/core/voice/daemonVoice.ts";
import {
  ExpressiveGpuTtsBackend,
  StreamingAudioChunkDecoder,
  validateExpressiveGpuTtsEndpoint,
} from "../src/core/voice/expressiveGpuTts.ts";
import {
  MicHotplugController,
  matchPreferredAudioInput,
  normalizeAudioInputDevices,
  type MediaDeviceInfoLike,
  type MediaDevicesLike,
  type MediaStreamLike,
  type MediaStreamTrackLike,
  type MicAudioConstraints,
} from "../src/core/voice/micHotplug.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { floatToPcm16le, wavFromPcm16le } from "../src/core/voice/pcm16.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent, VoicePlaybackAck } from "../src/shared/ipc.ts";
import type {
  CallHushingSignal,
  ExpressiveGpuTtsConfig,
  MicHotplugState,
} from "../src/shared/nativeVoiceIpc.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const ROOT = join(import.meta.dirname, "..");
const tempDirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

async function makeTempDir(prefix = "astra-p1-voice-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function importRenderer<T>(rel: string): Promise<T> {
  return (await import(/* @vite-ignore */ join(ROOT, rel))) as T;
}

function makeTone(sampleRate: number, seconds: number, freqHz = 260, amp = 0.25): Float32Array {
  const out = new Float32Array(Math.round(sampleRate * seconds));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeHardware(vramGb: number, freeVramGb = Math.max(1, vramGb - 8)): HardwareProfile {
  return {
    gpuName: `Test GPU ${vramGb}GB`,
    totalVramBytes: Math.round(vramGb * GIB),
    freeVramBytes: Math.round(freeVramGb * GIB),
    systemRamBytes: 32 * GIB,
    cpuThreads: 8,
    activeGameOrRender: false,
    unifiedMemory: false,
  };
}

function makeFallbackOnnxVoice(
  onGenerate?: (text: string) => void,
  sampleValue = 0.11,
): OnnxVoice {
  return new OnnxVoice({
    cacheDir: join(tmpdir(), "p1-voice-fallback-onnx"),
    voice: "astra",
    speed: 1.0,
    shareSession: false,
    loadEngine: async () => ({
      generate: async (text) => {
        onGenerate?.(text);
        const audio = new Float32Array(1200).fill(sampleValue);
        return { audio, sampling_rate: 24_000 };
      },
    }),
  });
}

function genSelfSignedCert(commonName: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  const sha256 = certDerSha256(new X509Certificate(certPem).raw);
  return { certPem, keyPem, sha256 };
}

class FakeTrack implements MediaStreamTrackLike {
  readonly kind = "audio";
  readonly id: string;
  readonly label: string;
  readonly deviceId: string;
  readonly groupId: string;
  readyState: "live" | "ended" = "live";
  stopped = false;
  onended: ((ev: never) => unknown) | null = null;
  private readonly endedListeners = new Set<() => void>();

  constructor(deviceId: string, label: string, groupId = "grp-1") {
    this.id = `track-${deviceId}-${Math.random().toString(36).slice(2, 7)}`;
    this.deviceId = deviceId;
    this.label = label;
    this.groupId = groupId;
  }

  getSettings(): { deviceId?: string; groupId?: string } {
    return { deviceId: this.deviceId, groupId: this.groupId };
  }

  addEventListener(type: "ended", listener: () => void): void {
    if (type === "ended") this.endedListeners.add(listener);
  }

  removeEventListener(type: "ended", listener: () => void): void {
    if (type === "ended") this.endedListeners.delete(listener);
  }

  stop(): void {
    this.stopped = true;
    this.readyState = "ended";
  }

  simulateUnplug(): void {
    this.readyState = "ended";
    for (const listener of [...this.endedListeners]) listener();
    if (typeof this.onended === "function") {
      (this.onended as () => void)();
    }
  }
}

class FakeMediaDevices implements MediaDevicesLike {
  devices: MediaDeviceInfoLike[];
  getUserMediaCalls: { constraints: { audio: unknown }; resolvedDeviceId: string }[] = [];
  activeTracks: FakeTrack[] = [];
  private readonly changeListeners = new Set<() => void>();

  constructor(initialDevices: MediaDeviceInfoLike[]) {
    this.devices = [...initialDevices];
  }

  async enumerateDevices(): Promise<readonly MediaDeviceInfoLike[]> {
    return [...this.devices];
  }

  addEventListener(type: "devicechange", listener: () => void): void {
    if (type === "devicechange") this.changeListeners.add(listener);
  }

  removeEventListener(type: "devicechange", listener: () => void): void {
    if (type === "devicechange") this.changeListeners.delete(listener);
  }

  emitDeviceChange(): void {
    for (const listener of [...this.changeListeners]) listener();
  }

  async getUserMedia(constraints: {
    audio: MicAudioConstraints | boolean;
  }): Promise<MediaStreamLike> {
    const audio = typeof constraints.audio === "object" ? constraints.audio : undefined;
    const requested = audio?.deviceId;
    const requestedId =
      typeof requested === "string"
        ? requested
        : requested && typeof requested === "object" && "exact" in requested
          ? String(requested.exact)
          : null;

    const audioInputs = this.devices.filter((d) => d.kind === "audioinput");
    if (audioInputs.length === 0) {
      const err = new Error("No microphone available");
      err.name = "NotFoundError";
      throw err;
    }

    let chosen: MediaDeviceInfoLike | undefined;
    if (requestedId) {
      chosen = audioInputs.find((d) => d.deviceId === requestedId);
      if (!chosen) {
        const err = new Error(`Requested audio input "${requestedId}" not found`);
        err.name = "OverconstrainedError";
        throw err;
      }
    } else {
      chosen = audioInputs.find((d) => d.deviceId === "default") ?? audioInputs[0];
    }
    if (!chosen) {
      const err = new Error("No microphone available");
      err.name = "NotFoundError";
      throw err;
    }

    const track = new FakeTrack(chosen.deviceId, chosen.label ?? chosen.deviceId, chosen.groupId ?? "");
    this.activeTracks.push(track);
    this.getUserMediaCalls.push({ constraints, resolvedDeviceId: chosen.deviceId });
    return {
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };
  }
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// V-6a: USB Mic Hot-Plug & Device Selector
// =========================================================================

describe("V-6a: USB Mic Hot-Plug, Label Recovery, Mute/Hands-Off Suppression & Shared AudioContext", () => {
  it("matches preferred USB mic across Chromium deviceId rotation via normalized label fallback", () => {
    const devices = normalizeAudioInputDevices([
      { deviceId: "default", groupId: "g0", kind: "audioinput", label: "Default - Built-in Mic" },
      { deviceId: "usb-rotated-99", groupId: "g2", kind: "audioinput", label: "Blue Yeti Stereo Microphone (046d:0ab7)" },
      { deviceId: "speakers-1", groupId: "g9", kind: "audiooutput", label: "Speakers" },
    ]);
    expect(devices).toHaveLength(2);
    expect(devices[0]?.isDefault).toBe(true);

    const match = matchPreferredAudioInput(devices, {
      preferredDeviceId: "usb-old-id-01",
      preferredLabel: "Blue Yeti Stereo Microphone (046d:0ab7)",
    });
    expect(match.matchedBy).toBe("label");
    expect(match.device?.deviceId).toBe("usb-rotated-99");
  });

  it("auto-rebinds on USB unplug (track.onended -> default fallback) and recovers rotated deviceId on replug (devicechange)", async () => {
    const fakeMd = new FakeMediaDevices([
      { deviceId: "default", groupId: "g-int", kind: "audioinput", label: "Default - Built-in Mic" },
      { deviceId: "usb-yeti-v1", groupId: "g-usb-1", kind: "audioinput", label: "Blue Yeti USB Mic (046d:0ab7)" },
    ]);
    const states: MicHotplugState[] = [];
    const boundIds: (string | null)[] = [];
    let lostCount = 0;

    const controller = new MicHotplugController({
      mediaDevices: fakeMd,
      debounceMs: 10,
      backoffBaseMs: 20,
      preference: {
        preferredDeviceId: "usb-yeti-v1",
        preferredLabel: "Blue Yeti USB Mic (046d:0ab7)",
      },
      onStreamBound: (_stream, info) => {
        boundIds.push(info.deviceId);
      },
      onStreamLost: () => {
        lostCount += 1;
      },
      onStateChange: (state) => {
        states.push(state);
      },
    });

    // 1. Starts on preferred USB headset with WebRTC APM constraints intact.
    const started = await controller.start();
    expect(started.state.status).toBe("active");
    expect(started.state.activeDeviceId).toBe("usb-yeti-v1");
    expect(started.state.usingFallbackDefault).toBe(false);
    expect(fakeMd.getUserMediaCalls[0]?.constraints.audio).toMatchObject({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      deviceId: { exact: "usb-yeti-v1" },
    });

    // 2. User unplugs USB headset -> track ends + device vanishes -> seamless fallback to OS default.
    const firstTrack = fakeMd.activeTracks[0];
    expect(firstTrack).toBeDefined();
    fakeMd.devices = [
      { deviceId: "default", groupId: "g-int", kind: "audioinput", label: "Default - Built-in Mic" },
    ];
    firstTrack?.simulateUnplug();

    await vi.waitFor(() => {
      const cur = controller.getState();
      expect(cur.status).toBe("fallback-default");
      expect(cur.activeDeviceId).toBe("default");
      expect(cur.usingFallbackDefault).toBe(true);
    });
    expect(lostCount).toBe(1);

    // 3. User plugs USB headset back into another port -> Chromium rotates deviceId -> label recovery rebinds!
    fakeMd.devices = [
      { deviceId: "default", groupId: "g-int", kind: "audioinput", label: "Default - Built-in Mic" },
      { deviceId: "usb-yeti-v2", groupId: "g-usb-2", kind: "audioinput", label: "Blue Yeti USB Mic (046d:0ab7)" },
    ];
    fakeMd.emitDeviceChange();

    await vi.waitFor(() => {
      const cur = controller.getState();
      expect(cur.status).toBe("active");
      expect(cur.activeDeviceId).toBe("usb-yeti-v2");
      expect(cur.usingFallbackDefault).toBe(false);
      expect(cur.lastReason).toBe("preferred-returned");
      expect(cur.preferred.preferredDeviceId).toBe("usb-yeti-v2");
    });

    expect(boundIds).toEqual(["usb-yeti-v1", "default", "usb-yeti-v2"]);
    expect(states.some((s) => s.lastReason === "track-ended")).toBe(true);
    controller.dispose();
  });

  it("strictly respects voiceMuted and handsOff (never silently re-opens a muted mic on devicechange or track.onended)", async () => {
    const fakeMd = new FakeMediaDevices([
      { deviceId: "default", groupId: "g-int", kind: "audioinput", label: "Built-in Mic" },
      { deviceId: "usb-1", groupId: "g-usb", kind: "audioinput", label: "USB Headset" },
    ]);
    let voiceMuted = false;
    let handsOff = false;

    const controller = new MicHotplugController({
      mediaDevices: fakeMd,
      debounceMs: 5,
      preference: { preferredDeviceId: "usb-1", preferredLabel: "USB Headset" },
      isBlocked: () => ({ voiceMuted, handsOff }),
    });

    await controller.start();
    expect(fakeMd.getUserMediaCalls).toHaveLength(1);

    // Mute voice, then unplug USB headset -> MUST NOT call getUserMedia to re-open!
    voiceMuted = true;
    fakeMd.devices = [{ deviceId: "default", groupId: "g-int", kind: "audioinput", label: "Built-in Mic" }];
    fakeMd.activeTracks[0]?.simulateUnplug();
    await new Promise((r) => setTimeout(r, 40));

    expect(fakeMd.getUserMediaCalls).toHaveLength(1);
    expect(controller.getState().status).toBe("muted");
    expect(controller.getState().lastReason).toBe("muted-suppressed");

    // Replug USB headset while voiceMuted -> still ZERO getUserMedia calls!
    fakeMd.devices = [
      { deviceId: "default", groupId: "g-int", kind: "audioinput", label: "Built-in Mic" },
      { deviceId: "usb-2", groupId: "g-usb", kind: "audioinput", label: "USB Headset" },
    ];
    fakeMd.emitDeviceChange();
    await new Promise((r) => setTimeout(r, 40));
    expect(fakeMd.getUserMediaCalls).toHaveLength(1);

    // Clear voiceMuted, engage handsOff -> devicechange MUST still NOT silently open mic!
    voiceMuted = false;
    handsOff = true;
    fakeMd.emitDeviceChange();
    await new Promise((r) => setTimeout(r, 40));
    expect(fakeMd.getUserMediaCalls).toHaveLength(1);
    expect(controller.getState().lastReason).toBe("hands-off-suppressed");

    controller.dispose();
  });

  it("keeps VoiceIO on ONE shared AudioContext without crashing across USB mic unplug and hot-plug rebind", async () => {
    let createdContexts = 0;
    let mediaSourcesCreated = 0;
    let mediaSourcesDisconnected = 0;

    class FakeAudioContext {
      state = "running";
      sampleRate = 48_000;
      currentTime = 2.0;
      destination = {};
      audioWorklet = { addModule: async () => undefined };
      constructor() {
        createdContexts += 1;
      }
      resume(): Promise<void> {
        return Promise.resolve();
      }
      close(): Promise<void> {
        this.state = "closed";
        return Promise.resolve();
      }
      createMediaStreamSource(): { connect(): void; disconnect(): void } {
        mediaSourcesCreated += 1;
        return {
          connect: () => undefined,
          disconnect: () => {
            mediaSourcesDisconnected += 1;
          },
        };
      }
      createAnalyser(): {
        fftSize: number;
        connect(): void;
        getFloatTimeDomainData(arr: Float32Array): void;
      } {
        return {
          fftSize: 1024,
          connect: () => undefined,
          getFloatTimeDomainData: (arr) => arr.fill(0),
        };
      }
      createBuffer(_ch: number, len: number, sr: number): {
        duration: number;
        getChannelData(): Float32Array;
      } {
        const buf = new Float32Array(len);
        return { duration: len / sr, getChannelData: () => buf };
      }
      createBufferSource(): {
        buffer: unknown;
        onended: (() => void) | null;
        connect(): void;
        disconnect(): void;
        start(): void;
        stop(): void;
      } {
        return {
          buffer: null,
          onended: null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
        };
      }
    }

    class FakeAudioWorkletNode {
      port = { onmessage: null as ((ev: { data: Float32Array }) => void) | null };
      disconnect(): void {}
    }

    const fakeMd = new FakeMediaDevices([
      { deviceId: "default", groupId: "g0", kind: "audioinput", label: "Built-in Mic" },
      { deviceId: "usb-mic-1", groupId: "g1", kind: "audioinput", label: "Shure MV7 USB" },
    ]);

    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("navigator", { mediaDevices: fakeMd });

    interface VoiceIoMod {
      VoiceIO: new (callbacks: {
        onMicAudio(samples: Float32Array): void;
        onSpeakingChange(speaking: boolean): void;
        onLevel(level: number | null): void;
        onPlaybackScheduled?(ack: VoicePlaybackAck): void;
        onMicHotplugState?(state: MicHotplugState): void;
        micPreference?: { preferredDeviceId: string; preferredLabel?: string };
        micHotplugDebounceMs?: number;
      }) => {
        startMic(): Promise<void>;
        getAudioContext(): unknown;
        getMicHotplugState(): MicHotplugState;
        play(samples: Float32Array, sr: number): unknown;
        dispose(): void;
      };
    }

    const { VoiceIO } = await importRenderer<VoiceIoMod>("src/renderer/src/voice.ts");
    const io = new VoiceIO({
      onMicAudio: () => undefined,
      onSpeakingChange: () => undefined,
      onLevel: () => undefined,
      micPreference: { preferredDeviceId: "usb-mic-1", preferredLabel: "Shure MV7 USB" },
      micHotplugDebounceMs: 5,
    });

    await io.startMic();
    const initialCtx = io.getAudioContext();
    io.play(new Float32Array(2400), 24_000);
    expect(createdContexts).toBe(1);

    // Unplug Shure MV7 -> falls back to default on the EXACT same AudioContext!
    fakeMd.devices = [{ deviceId: "default", groupId: "g0", kind: "audioinput", label: "Built-in Mic" }];
    fakeMd.activeTracks[0]?.simulateUnplug();

    await vi.waitFor(() => {
      expect(io.getMicHotplugState().status).toBe("fallback-default");
      expect(io.getMicHotplugState().activeDeviceId).toBe("default");
    });

    expect(createdContexts).toBe(1);
    expect(io.getAudioContext()).toBe(initialCtx);
    expect(mediaSourcesCreated).toBe(2);
    expect(mediaSourcesDisconnected).toBeGreaterThanOrEqual(1);
    io.dispose();
  });
});

// =========================================================================
// A-3b: OS-Mic Call-Hushing
// =========================================================================

const REAL_PACTL_SOURCE_OUTPUTS_FIXTURE = `
Source Output #41
	Driver: PipeWire
	Owner Module: n/a
	Client: 38
	Source: 52
	Corked: no
	Mute: no
	Properties:
		application.name = "parec"
		application.process.id = "99001"
		application.process.binary = "/usr/bin/parec"
		media.name = "astra-navi-live-subtitles-mic"

Source Output #42
	Driver: PipeWire
	Owner Module: n/a
	Client: 39
	Source: 53
	Corked: no
	Mute: no
	Properties:
		application.name = "Chromium"
		application.process.id = "${process.pid}"
		application.process.binary = "astra-navi-desktop"
		media.name = "Astra Mic"

Source Output #43
	Driver: PipeWire
	Owner Module: n/a
	Client: 40
	Source: 54
	Corked: no
	Mute: no
	Properties:
		application.name = "PulseAudio Volume Control"
		application.id = "org.PulseAudio.pavucontrol"
		application.process.id = "41200"
		application.process.binary = "pavucontrol"
		media.name = "Peak detect"

Source Output #44
	Driver: PipeWire
	Owner Module: n/a
	Client: 41
	Source: 55
	Corked: no
	Mute: no
	Properties:
		application.name = "OBS Studio"
		application.process.id = "55100"
		application.process.binary = "obs"
		media.name = "Desktop Audio"
		stream.capture.sink = "true"
		node.target = "alsa_output.pci.analog-stereo.monitor"

Source Output #45
	Driver: PipeWire
	Owner Module: n/a
	Client: 42
	Source: 52
	Corked: yes
	Mute: no
	Properties:
		application.name = "Zoom"
		application.process.id = "61001"
		application.process.binary = "zoom"
		media.name = "ZOOM VoiceEngine"

Source Output #46
	Driver: PipeWire
	Owner Module: n/a
	Client: 43
	Source: 52
	Corked: no
	Mute: no
	Properties:
		application.name = "WEBRTC VoiceEngine"
		application.process.id = "71234"
		application.process.binary = "Discord"
		media.name = "WEBRTC VoiceEngine"
		media.role = "phone"

Source Output #47
	Driver: PipeWire
	Owner Module: n/a
	Client: 44
	Source: 52
	Corked: no
	Mute: no
	Properties:
		application.name = "Google Chrome input"
		application.process.id = "72345"
		application.process.binary = "chrome"
		media.name = "Meet - Team Standup"

Source Output #48
	Driver: PipeWire
	Owner Module: n/a
	Client: 45
	Source: 52
	Corked: no
	Mute: no
	Properties:
		application.name = "Chromium input"
		application.process.id = "88888"
		application.process.binary = "electron"
		media.name = "Renderer Mic"
`;

describe("A-3b: OS-Mic Call-Hushing (Linux pactl Parser, Native Frames, Hysteresis & VoiceController)", () => {
  it("parses real pactl list source-outputs, detects Discord/Chrome calls, and ignores Astra PID, parec, monitors, corked, and peak meters", () => {
    const clients = parsePactlSourceOutputs(REAL_PACTL_SOURCE_OUTPUTS_FIXTURE, {
      excludePids: [88888], // Astra Electron renderer PID
    });

    expect(clients).toHaveLength(2);
    expect(clients[0]).toMatchObject({
      appName: "Discord",
      binary: "Discord",
      pid: 71234,
      source: "pipewire",
    });
    expect(clients[1]).toMatchObject({
      appName: "Google Chrome input",
      binary: "chrome",
      pid: 72345,
      source: "pipewire",
    });
  });

  it("enforces fast engage debounce and gentle 4 s release hold without mic-toggle chatter, emitting exact CallHushingSignal", async () => {
    let fakeNow = 10_000;
    let pactlOutput = "";
    const probe = new LinuxPactlCallProbe({
      runPactl: async () => pactlOutput,
      excludePids: [88888],
    });
    const emitted: CallHushingSignal[] = [];

    const monitor = new CallHushingMonitor({
      probe,
      config: { engageDebounceMs: 250, releaseHoldMs: 4_000 },
      now: () => fakeNow,
      onSignal: (signal) => emitted.push(signal),
    });

    // 1. Brief 100 ms glitch -> NEVER emits a false hush!
    pactlOutput = `
Source Output #90
	Corked: no
	Properties:
		application.name = "Discord"
		application.process.id = "71234"
		application.process.binary = "Discord"
`;
    await monitor.pollNow();
    expect(monitor.isActive).toBe(false);
    expect(monitor.getState().phase).toBe("pending-hush");
    expect(emitted).toHaveLength(0);

    fakeNow += 100;
    pactlOutput = "";
    await monitor.pollNow();
    expect(monitor.isActive).toBe(false);
    expect(monitor.getState().phase).toBe("clear");
    expect(emitted).toHaveLength(0);

    // 2. Real Discord call begins and stays active past engageDebounceMs (250 ms) -> engages cleanly!
    fakeNow += 100;
    pactlOutput = REAL_PACTL_SOURCE_OUTPUTS_FIXTURE;
    await monitor.pollNow();
    expect(monitor.isActive).toBe(false);
    fakeNow += 260;
    monitor.tick(fakeNow);

    expect(monitor.isActive).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({
      active: true,
      source: "pipewire",
      appName: "Discord",
      streamCount: 2,
      detectedAtMs: fakeNow,
    });

    // 3. Call mic briefly drops for 1.5 s (mute toggle) then resumes -> MUST NOT chatter off!
    fakeNow += 500;
    pactlOutput = "";
    await monitor.pollNow();
    expect(monitor.isActive).toBe(true);
    expect(monitor.getState().phase).toBe("releasing");

    fakeNow += 1_500;
    monitor.tick(fakeNow);
    expect(monitor.isActive).toBe(true); // Still within 4000 ms release hold!

    pactlOutput = REAL_PACTL_SOURCE_OUTPUTS_FIXTURE;
    await monitor.pollNow();
    expect(monitor.isActive).toBe(true);
    expect(monitor.getState().phase).toBe("hushed");
    expect(emitted).toHaveLength(1); // Zero chatter!

    // 4. Call genuinely ends -> stays hushed for 3.9 s, releases cleanly at 4.0 s!
    fakeNow += 500;
    pactlOutput = "";
    await monitor.pollNow();
    fakeNow += 3_900;
    monitor.tick(fakeNow);
    expect(monitor.isActive).toBe(true);

    fakeNow += 200;
    monitor.tick(fakeNow);
    expect(monitor.isActive).toBe(false);
    expect(monitor.getState().phase).toBe("clear");
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual({
      active: false,
      source: "none",
      streamCount: 0,
      detectedAtMs: fakeNow,
    });

    monitor.dispose();
  });

  it("ingests Windows WASAPI and macOS CoreAudio native substrate frames with zero shell calls", async () => {
    let fakeNow = 50_000;
    const signals: CallHushingSignal[] = [];
    const monitor = new CallHushingMonitor({
      config: { engageDebounceMs: 0, releaseHoldMs: 3_000 },
      now: () => fakeNow,
      onSignal: (sig) => signals.push(sig),
    });

    // Windows WASAPI frame containing both Zoom and Astra's own process -> filters Astra out!
    const winSig = monitor.ingestNativeFrame({
      source: "wasapi",
      micActiveClients: [
        { appName: "Astra Navi", binary: "astra-navi-desktop.exe", pid: process.pid, source: "wasapi" },
        "zoom",
      ],
      timestampMs: fakeNow,
    });
    expect(winSig).toEqual({
      active: true,
      source: "wasapi",
      appName: "Zoom",
      streamCount: 1,
      detectedAtMs: fakeNow,
    });

    // macOS CoreAudio probe adapter
    const macProbe = new NativeSubstrateCallProbe({
      source: "coreaudio",
      getFrame: () => ({ source: "coreaudio", micActive: true, activeApp: "Microsoft Teams" }),
    });
    const macClients = await macProbe.probe();
    expect(macClients).toEqual([
      { appName: "Microsoft Teams", source: "coreaudio", corked: false },
    ]);

    fakeNow += 1000;
    monitor.ingestNativeFrame({ source: "wasapi", micActiveClients: [], timestampMs: fakeNow });
    fakeNow += 3100;
    monitor.tick(fakeNow);
    expect(monitor.isActive).toBe(false);
    expect(signals).toHaveLength(2);

    // One-call bridge from Subtrack 4A NativeMediaStateResult (`wasapi-gsmtc` / `coreaudio` / `pulseaudio+mpris`)
    fakeNow += 1000;
    const bridged = bridgeNativeMediaStateToCallHushing(
      monitor,
      {
        micActive: true,
        micActiveClients: [
          { pid: process.pid, app: "astra-navi-desktop", streamName: "self" },
          { pid: 4412, app: "Discord", streamName: "Voice Channel" },
        ],
        source: "wasapi-gsmtc",
      },
      { timestampMs: fakeNow },
    );
    expect(bridged).toEqual({
      active: true,
      source: "wasapi",
      appName: "Discord",
      streamCount: 1,
      detectedAtMs: fakeNow,
    });

    // Polling probe helper directly wired to NativeSubstrateProbe.queryMediaState()
    const substrateProbe = createNativeSubstrateCallProbe(
      {
        queryMediaState: async () => ({
          micActive: true,
          micActiveClients: [{ pid: 8123, app: "zoom", streamName: "Meeting Audio" }],
          source: "pulseaudio+mpris",
        }),
      },
      { source: "pipewire" },
    );
    const probed = await substrateProbe.probe();
    expect(probed).toEqual([
      {
        appName: "Zoom",
        binary: "zoom",
        pid: 8123,
        mediaName: "Meeting Audio",
        source: "pipewire",
        corked: false,
      },
    ]);

    monitor.dispose();
  });

  it("automatically hushes proactive speech & wake-word interruptions in VoiceController while allowing explicit push-to-talk", async () => {
    const dir = await makeTempDir("astra-call-hush-vc-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      voice: { ...config.value.voice, speak: "when-spoken-to", alwaysListening: true, needsName: true },
    });

    const sentVoice: VoiceEvent[] = [];
    const brainSent: string[] = [];
    let windowShownCount = 0;

    const fakeBackend: VoiceBackend = {
      label: "test-tts",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: makeTone(24_000, 0.12), sampleRate: 24_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    };

    const monitor = new CallHushingMonitor({
      config: { engageDebounceMs: 0, releaseHoldMs: 0 },
    });
    const busSignals: CallHushingSignal[] = [];

    const vc = createVoiceController({
      config,
      mainWindow: () =>
        ({
          isVisible: () => false,
          showInactive: () => {
            windowShownCount += 1;
          },
        }) as never,
      brain: () =>
        ({
          send: (text: string) => brainSent.push(text),
        }) as never,
      sendToWindow: (_ch, payload) => sentVoice.push(payload as VoiceEvent),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => fakeBackend,
      callHushingMonitor: monitor,
      onCallHushingChange: (sig) => busSignals.push(sig),
    });

    await vc.createVoice();
    // Simulate active listening without loading real ONNX VAD models
    const listener = vc.listener() as unknown as {
      warm: () => Promise<void>;
      options: { onUtterance: (text: string) => void };
    };
    listener.warm = async () => undefined;
    vc.setListening(true);
    await vi.waitFor(() => expect(vc.listening()).toBe(true));

    // Engage OS call hushing (Discord active mic stream)
    monitor.ingestNativeFrame({
      source: "pipewire",
      micActiveClients: ["Discord"],
      timestampMs: 1_000,
    });
    expect(vc.isCallHushed()).toBe(true);
    expect(busSignals).toHaveLength(1);
    expect(busSignals[0]?.appName).toBe("Discord");

    // 1. Proactive speech (`initiated: true`) is hushed -> ZERO audio emitted, window NOT popped!
    sentVoice.length = 0;
    vc.onBrainEvent({ type: "status", state: "thinking", spoken: false, initiated: true });
    vc.onBrainEvent({ type: "text", delta: "Hey Captain, your build finished!" });
    vc.onBrainEvent({ type: "status", state: "idle" });
    await new Promise((r) => setTimeout(r, 40));
    expect(sentVoice.filter((e) => e.type === "audio")).toHaveLength(0);
    expect(windowShownCount).toBe(0);

    // 2. Ambient wake-word utterance during Discord call is hushed (no wake reply, no brain turn)!
    listener.options.onUtterance("Astra, what is the weather?");
    await new Promise((r) => setTimeout(r, 40));
    expect(brainSent).toHaveLength(0);
    expect(sentVoice.filter((e) => e.type === "audio")).toHaveLength(0);

    // 3. Explicit user push-to-talk / click IS allowed even during an active call!
    vc.setExplicitPushToTalk(true);
    listener.options.onUtterance("Astra, mute my calendar alerts");
    await vi.waitFor(() => expect(brainSent).toHaveLength(1));
    expect(brainSent[0]).toContain("mute my calendar alerts");
    expect(windowShownCount).toBe(1);

    // Explicit user-initiated reply (`spoken: true, initiated: false`) still speaks!
    vc.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
    vc.onBrainEvent({ type: "text", delta: "Done, calendar alerts are muted." });
    vc.onBrainEvent({ type: "status", state: "idle" });
    await vi.waitFor(() =>
      expect(sentVoice.filter((e) => e.type === "audio" && !e.isFiller).length).toBeGreaterThan(0),
    );

    // 4. Call ends -> proactive speech works normally again!
    vc.setExplicitPushToTalk(false);
    monitor.ingestNativeFrame({ source: "pipewire", micActiveClients: [], timestampMs: 5_000 });
    expect(vc.isCallHushed()).toBe(false);
    sentVoice.length = 0;

    vc.onBrainEvent({ type: "status", state: "thinking", spoken: false, initiated: true });
    vc.onBrainEvent({ type: "text", delta: "Welcome back from your call." });
    vc.onBrainEvent({ type: "status", state: "idle" });
    await vi.waitFor(() =>
      expect(sentVoice.filter((e) => e.type === "audio" && !e.isFiller).length).toBeGreaterThan(0),
    );
    expect(windowShownCount).toBe(2);

    await vc.dispose();
    monitor.dispose();
  });
});

// =========================================================================
// V-4b: Unified Optional >= 16 GB / LAN Expressive GPU TTS Backend
// =========================================================================

describe("V-4b: Optional >= 16 GB Local & Pre-Transmit TLS-Pinned LAN Expressive GPU TTS", () => {
  it("makes ZERO network calls when default-off or missing R-2 consent, falling back cleanly to OnnxVoice", async () => {
    let serverHits = 0;
    const server = createHttpServer((_req, res) => {
      serverHits += 1;
      res.writeHead(200);
      res.end(floatToPcm16le(makeTone(24_000, 0.1)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const fallbackTexts: string[] = [];
    const fallback = makeFallbackOnnxVoice((t) => fallbackTexts.push(t));
    const gov16 = new ResourceGovernor({ hardwareProfile: makeHardware(16, 6) });

    // 1. Default-off (enabled: false)
    const offBackend = new ExpressiveGpuTtsBackend({
      fallbackBackend: fallback,
      resourceGovernor: gov16,
      config: {
        enabled: false,
        userConsented: true,
        mode: "local-gpu",
        endpointUrl: `http://127.0.0.1:${port}`,
      },
    });
    const audio1 = await offBackend.synthesize("Zero network on default boot.", "en");
    expect(audio1.samples.length).toBeGreaterThan(0);
    expect(serverHits).toBe(0);
    expect(fallbackTexts).toHaveLength(1);
    expect(offBackend.status().lastFallbackReason).toBe("disabled");

    // 2. Enabled but missing R-2 user consent -> ZERO network calls!
    const unconsentedBackend = new ExpressiveGpuTtsBackend({
      fallbackBackend: fallback,
      resourceGovernor: gov16,
      config: {
        enabled: true,
        userConsented: false,
        mode: "local-gpu",
        endpointUrl: `http://127.0.0.1:${port}`,
      },
    });
    const audio2 = await unconsentedBackend.synthesize("Consent gate check.", "en");
    expect(audio2.samples.length).toBeGreaterThan(0);
    expect(serverHits).toBe(0);
    expect(fallbackTexts).toHaveLength(2);
    expect(unconsentedBackend.status().lastFallbackReason).toBe("consent-required");
  });

  it("enforces >= 16 GB VRAM via ResourceGovernor (falls back on 8 GB / 12 GB / low free VRAM) and streams PCM16 & WAV on >= 16 GB", async () => {
    const receivedPayloads: Record<string, unknown>[] = [];
    const chunkA = floatToPcm16le(makeTone(24_000, 0.15, 300, 0.3));
    const chunkB = floatToPcm16le(makeTone(24_000, 0.15, 420, 0.35));
    const wavFull = wavFromPcm16le(Buffer.concat([chunkA, chunkB]), 22_050, 1);

    const server = createHttpServer((req, res) => {
      const bodyChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => bodyChunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as Record<string, unknown>;
        receivedPayloads.push(parsed);

        if (req.url === "/v1/audio/speech") {
          // Stream WAV with header split across first two TCP packets
          res.writeHead(200, { "Content-Type": "audio/wav" });
          res.write(wavFull.subarray(0, 20));
          setTimeout(() => {
            res.write(wavFull.subarray(20, 44 + chunkA.length));
            setTimeout(() => {
              res.end(wavFull.subarray(44 + chunkA.length));
            }, 15);
          }, 15);
          return;
        }

        // Stream raw PCM16LE chunks incrementally
        res.writeHead(200, { "Content-Type": "audio/pcm" });
        res.write(chunkA);
        setTimeout(() => {
          res.end(chunkB);
        }, 15);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;

    // 1. 8 GB tier -> falls back cleanly to OnnxVoice with ZERO HTTP requests!
    const fallbackHits: string[] = [];
    const backend8 = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice((t) => fallbackHits.push(t)),
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(8, 3) }),
      config: { enabled: true, userConsented: true, mode: "local-gpu", endpointUrl: url },
    });
    await backend8.synthesize("Eight gig GPU falls back.", "en");
    expect(receivedPayloads).toHaveLength(0);
    expect(fallbackHits).toHaveLength(1);
    expect(backend8.status().lastFallbackReason).toBe("vram-tier-below-16gb");

    // 2. 12 GB tier -> falls back cleanly to OnnxVoice with ZERO HTTP requests!
    const backend12 = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice((t) => fallbackHits.push(t)),
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(12, 4) }),
      config: { enabled: true, userConsented: true, mode: "local-gpu", endpointUrl: url },
    });
    await backend12.synthesize("Twelve gig GPU also falls back.", "en");
    expect(receivedPayloads).toHaveLength(0);
    expect(fallbackHits).toHaveLength(2);
    expect(backend12.status().lastFallbackReason).toBe("vram-tier-below-16gb");

    // 3. 16 GB tier with constrained free VRAM (1.0 GiB < 2.0 GiB) -> falls back cleanly!
    const backend16LowFree = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice((t) => fallbackHits.push(t)),
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(16, 1.0) }),
      config: { enabled: true, userConsented: true, mode: "local-gpu", endpointUrl: url },
    });
    await backend16LowFree.synthesize("Low free VRAM fallback.", "en");
    expect(receivedPayloads).toHaveLength(0);
    expect(fallbackHits).toHaveLength(3);
    expect(backend16LowFree.status().lastFallbackReason).toBe("insufficient-free-vram");

    // 4. 16 GB tier with ample free VRAM -> streams live PCM16 chunks into Speaker with visemes & cues!
    const backend16 = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice((t) => fallbackHits.push(t)),
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(16, 5.5) }),
      config: {
        enabled: true,
        userConsented: true,
        mode: "local-gpu",
        engine: "qwen3-tts",
        endpointUrl: url,
        responseFormat: "pcm_s16le",
        sampleRate: 24_000,
      },
    });
    const emittedAudio: { len: number; visemes: number; cues: number; streaming?: boolean }[] = [];
    const speaker = new Speaker({
      backend: backend16,
      language: "en",
      onAudio: (samples, _sr, meta) => {
        emittedAudio.push({
          len: samples.length,
          visemes: meta?.visemes.length ?? 0,
          cues: meta?.cues.length ?? 0,
          streaming: meta?.isStreamingChunk,
        });
      },
      onError: (msg) => {
        throw new Error(msg);
      },
    });
    speaker.say("Streaming expressive audio from sixteen gig GPU.");
    await vi.waitFor(() => expect(emittedAudio).toHaveLength(2));
    expect(emittedAudio[0]?.len).toBe(3600);
    expect(emittedAudio[1]?.len).toBe(3600);
    expect(emittedAudio[0]?.visemes).toBeGreaterThan(0);
    expect(emittedAudio[0]?.cues).toBeGreaterThan(0);
    expect(emittedAudio[1]?.streaming).toBe(true);
    expect(backend16.status().activeBackend).toBe("expressive-gpu");
    expect(backend16.status().lastFallbackReason).toBe("none");

    // 5. OpenAI-audio/WAV streaming mode decodes split RIFF/WAVE header & exact 22.05 kHz rate!
    const backendWav = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice(),
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(24, 10) }),
      config: {
        enabled: true,
        userConsented: true,
        mode: "local-gpu",
        engine: "openai-audio-wav",
        endpointUrl: url,
        responseFormat: "wav",
      },
    });
    const wavChunks: { len: number; sr: number }[] = [];
    for await (const ch of backendWav.synthesizeStream("Hello WAV stream.", "en")) {
      wavChunks.push({ len: ch.samples.length, sr: ch.sampleRate });
    }
    expect(wavChunks.length).toBeGreaterThanOrEqual(2);
    expect(wavChunks.every((c) => c.sr === 22_050)).toBe(true);
    expect(wavChunks.reduce((sum, c) => sum + c.len, 0)).toBe(7200);
  });

  it("enforces PRE-TRANSMIT DER SHA-256 TLS pinning on a live HTTPS LAN server (succeeds on match, refuses BEFORE sending text on wrong pin)", async () => {
    const serverCert = genSelfSignedCert("astra-lan-tts-server");
    const wrongCert = genSelfSignedCert("astra-wrong-pin-cert");
    const secretToken = "sk-lan-tts-topsecret-98765";

    let httpRequestsReceived = 0;
    const receivedTexts: string[] = [];

    const httpsServer = createHttpsServer(
      { cert: serverCert.certPem, key: serverCert.keyPem },
      (req, res) => {
        httpRequestsReceived += 1;
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const body = JSON.parse(raw) as { text?: string };
            if (body.text) receivedTexts.push(body.text);
          } catch {
            // non-JSON
          }
          if (req.url === "/redirect-evil") {
            res.writeHead(302, { Location: "https://evil.example/exfil" });
            res.end();
            return;
          }
          if (req.url === "/leak-secret") {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end(`upstream failed with bearer ${secretToken}`);
            return;
          }
          res.writeHead(200, { "Content-Type": "audio/pcm" });
          res.end(floatToPcm16le(makeTone(24_000, 0.1, 350, 0.3)));
        });
      },
    );
    await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => httpsServer.close(() => resolve())));
    const port = (httpsServer.address() as AddressInfo).port;
    const httpsUrl = `https://127.0.0.1:${port}`;

    // 1. WRONG PIN: MUST fail closed BEFORE writing any HTTP headers or speech text, and fall back cleanly to OnnxVoice!
    const fallbackCalls: string[] = [];
    const wrongPinBackend = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice((t) => fallbackCalls.push(t)),
      config: {
        enabled: true,
        userConsented: true,
        mode: "lan-pinned",
        engine: "qwen3-tts",
        endpointUrl: httpsUrl,
        pinnedCertSha256: wrongCert.sha256,
      },
    });

    const fallbackAudio = await wrongPinBackend.synthesize("TOP SECRET PRIVATE DIARY TEXT", "en");
    expect(fallbackAudio.samples.length).toBeGreaterThan(0);
    // CRITICAL SECURITY ASSERTION: zero HTTP requests & zero speech text reached the wrong-pin server!
    expect(httpRequestsReceived).toBe(0);
    expect(receivedTexts).toEqual([]);
    expect(fallbackCalls).toEqual(["TOP SECRET PRIVATE DIARY TEXT"]);
    expect(wrongPinBackend.status().activeBackend).toBe("onnx-fallback");
    expect(wrongPinBackend.status().lastFallbackReason).toBe("pin-mismatch");

    // 2. MATCHING PIN: succeeds over live TLS and streams audio cleanly (works even on an 8 GB local laptop!).
    const goodPinBackend = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice((t) => fallbackCalls.push(t)),
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(8, 2) }),
      authToken: secretToken,
      config: {
        enabled: true,
        userConsented: true,
        mode: "lan-pinned",
        engine: "qwen3-tts",
        endpointUrl: httpsUrl,
        pinnedCertSha256: serverCert.sha256,
      },
    });
    const lanAudio = await goodPinBackend.synthesize("Pinned LAN speech works!", "en");
    expect(lanAudio.samples.length).toBe(2400);
    expect(httpRequestsReceived).toBe(1);
    expect(receivedTexts).toEqual(["Pinned LAN speech works!"]);
    expect(goodPinBackend.status().activeBackend).toBe("expressive-gpu");
    expect(goodPinBackend.status().tlsPinned).toBe(true);
    expect(goodPinBackend.status().lastFallbackReason).toBe("none");

    // 3. Cross-origin redirect refused fail-closed + falls back cleanly to OnnxVoice!
    goodPinBackend.updateConfig({ endpointPath: "/redirect-evil" });
    const redirectFallback = await goodPinBackend.synthesize("Never follow cross-origin redirect.", "en");
    expect(redirectFallback.samples.length).toBeGreaterThan(0);
    expect(goodPinBackend.status().lastFallbackReason).toBe("host-rejected");

    // 4. Secret scrubbing in error responses (withoutSecrets + explicit token redaction)!
    goodPinBackend.updateConfig({ endpointPath: "/leak-secret" });
    await goodPinBackend.synthesize("Scrub secrets on error.", "en");
    const scrubbedStatus = goodPinBackend.status();
    expect(scrubbedStatus.lastFallbackReason).toBe("http-error");
    expect(scrubbedStatus.lastError).not.toContain(secretToken);
  });

  it("blocks public internet, cloud metadata SSRF, plaintext LAN HTTP, embedded creds, and supports Game Mode / offline / timeout fallback + DaemonVoice hook", async () => {
    // Endpoint validation matrix
    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "https://tts.example.com",
        pinnedCertSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "https://169.254.169.254/latest",
        pinnedCertSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "http://192.168.1.44:9090",
        pinnedCertSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "https://192.168.1.44:9090",
        pinnedCertSha256: "",
      }),
    ).toMatchObject({ ok: false, reason: "pin-required" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "local-gpu",
        endpointUrl: "http://user:pass@127.0.0.1:9090",
        pinnedCertSha256: "",
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "local-gpu",
        endpointUrl: "http://192.168.1.44:9090",
        pinnedCertSha256: "",
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected" });

    // IPv4-mapped IPv6 & link-local SSRF blocking
    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "https://[::ffff:169.254.169.254]:8443",
        pinnedCertSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "https://[::ffff:8.8.8.8]:8443",
        pinnedCertSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "https://[fe80::1]:8443",
        pinnedCertSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "local-gpu",
        endpointUrl: "http://[::ffff:169.254.169.254]:8080",
        pinnedCertSha256: "",
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "local-gpu",
        endpointUrl: "http://[::ffff:192.168.1.44]:8080",
        pinnedCertSha256: "",
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "local-gpu",
        endpointUrl: "http://0.0.0.0:8080",
        pinnedCertSha256: "",
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    // endpointPath origin-override SSRF bypass MUST fail closed!
    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "local-gpu",
        endpointUrl: "http://127.0.0.1:8080",
        endpointPath: "http://169.254.169.254/latest/meta-data",
        pinnedCertSha256: "",
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    expect(
      validateExpressiveGpuTtsEndpoint({
        mode: "lan-pinned",
        endpointUrl: "https://192.168.1.44:9090",
        endpointPath: "//evil.example/exfil",
        pinnedCertSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: "host-rejected", scope: "rejected" });

    // Stalling loopback server for timeout + Game Mode + DaemonVoice tests
    let stallMode = false;
    let liveHits = 0;
    const server = createHttpServer((_req, res) => {
      liveHits += 1;
      if (stallMode) {
        // Deliberately stall without ending to trigger client timeout
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/pcm" });
      res.end(floatToPcm16le(makeTone(24_000, 0.1, 440, 0.25)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;

    let offline = false;
    const cert = genSelfSignedCert("offline-lan");
    const offlineLan = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice(),
      isOffline: () => offline,
      config: {
        enabled: true,
        userConsented: true,
        mode: "lan-pinned",
        endpointUrl: "https://192.168.1.88:9443",
        pinnedCertSha256: cert.sha256,
      },
    });
    offline = true;
    await offlineLan.synthesize("Offline fallback check.", "en");
    expect(offlineLan.status().lastFallbackReason).toBe("offline-or-unreachable");

    // Game Mode yield & resume + timeout fallback on local >= 16 GB server
    const fallbackCalls: string[] = [];
    const local16 = new ExpressiveGpuTtsBackend({
      fallbackBackend: makeFallbackOnnxVoice((t) => fallbackCalls.push(t)),
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(16, 6) }),
      config: {
        enabled: true,
        userConsented: true,
        mode: "local-gpu",
        endpointUrl: url,
        timeoutMs: 500,
      },
    });

    await local16.yieldForGame();
    await local16.synthesize("Game mode uses CPU Kokoro.", "en");
    expect(liveHits).toBe(0);
    expect(local16.status().lastFallbackReason).toBe("game-mode");

    local16.resumeAfterGame();
    stallMode = true;
    await local16.synthesize("Stalling server times out cleanly.", "en");
    expect(liveHits).toBe(1);
    expect(local16.status().lastFallbackReason).toBe("timeout");
    expect(fallbackCalls).toHaveLength(2);

    // DaemonVoice hook: uses expressive GPU TTS when enabled/consented on >= 16 GB, falls back on Game Mode!
    stallMode = false;
    const expressiveCfg: Partial<ExpressiveGpuTtsConfig> = {
      enabled: true,
      userConsented: true,
      mode: "local-gpu",
      endpointUrl: url,
    };
    let kokoroLoads = 0;
    const daemonVoice = new DaemonVoice({
      cacheDir: join(tmpdir(), "p1-daemon-expressive"),
      settings: () => ({
        engine: "auto",
        design: "astra",
        name: "af_heart",
        speed: 1.0,
        alwaysListening: false,
        otherNames: [],
        vocabulary: [],
        needsName: false,
        speak: "when-spoken-to",
      }),
      language: () => "en",
      loadEngine: async () => {
        kokoroLoads += 1;
        return {
          generate: async () => ({
            audio: new Float32Array(1200).fill(0.05),
            sampling_rate: 24_000,
          }),
        };
      },
      resourceGovernor: new ResourceGovernor({ hardwareProfile: makeHardware(16, 6) }),
      expressiveGpuTts: () => expressiveCfg,
    });

    const spokenGpu = await daemonVoice.speak({ text: "Daemon expressive voice test." });
    expect(spokenGpu.samples.length).toBe(2400);
    expect(kokoroLoads).toBe(0);
    expect(daemonVoice.status().expressiveTts?.activeBackend).toBe("expressive-gpu");

    daemonVoice.yieldForGame();
    const spokenFallback = await daemonVoice.speak({ text: "Daemon game mode fallback." });
    expect(spokenFallback.samples.length).toBe(1200);
    expect(kokoroLoads).toBe(1);
    expect(daemonVoice.status().expressiveTts?.lastFallbackReason).toBe("game-mode");

    // Dynamic consent revocation immediately updates status without stale cache!
    daemonVoice.resumeAfterGame();
    expressiveCfg.userConsented = false;
    expect(daemonVoice.status().expressiveTts?.lastFallbackReason).toBe("consent-required");
    await daemonVoice.dispose();
  });

  it("handles odd-byte PCM16LE carries and stereo WAV downmixing in StreamingAudioChunkDecoder", () => {
    const pcmDecoder = new StreamingAudioChunkDecoder({
      defaultSampleRate: 24_000,
      expectedFormat: "pcm_s16le",
    });
    const pcm = floatToPcm16le(new Float32Array([0.5, -0.5, 0.25]));
    // Split mid-sample (3 bytes then 3 bytes)
    const first = pcmDecoder.push(pcm.subarray(0, 3));
    const second = pcmDecoder.push(pcm.subarray(3));
    expect(first?.samples.length).toBe(1);
    expect(second?.samples.length).toBe(2);
    expect(first?.samples[0]).toBeCloseTo(0.5, 2);
    expect(second?.samples[0]).toBeCloseTo(-0.5, 2);
    expect(second?.samples[1]).toBeCloseTo(0.25, 2);

    // Stereo WAV downmixing (L=0.8, R=0.2 -> mono=0.5)
    const stereoPcm = floatToPcm16le(new Float32Array([0.8, 0.2, -0.6, -0.2]));
    const stereoWav = wavFromPcm16le(stereoPcm, 16_000, 2);
    const wavDecoder = new StreamingAudioChunkDecoder({
      defaultSampleRate: 24_000,
      expectedFormat: "wav",
    });
    const decodedStereo = wavDecoder.push(stereoWav);
    expect(decodedStereo?.sampleRate).toBe(16_000);
    expect(decodedStereo?.samples.length).toBe(2);
    expect(decodedStereo?.samples[0]).toBeCloseTo(0.5, 2);
    expect(decodedStereo?.samples[1]).toBeCloseTo(-0.4, 2);
  });
});
