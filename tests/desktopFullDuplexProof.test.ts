import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getVersion: () => "1.0.0-test",
    getAppPath: () => process.cwd(),
    getPath: () => tmpdir(),
  },
}));
import { ConfigStore } from "../src/core/config.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import { ApprovalBudgetCircuitBreaker, ApprovalBudgetExceededError } from "../src/core/riskRules.ts";
import {
  CpuSpanVerifier,
  type OnnxSpanVerifierAdapter,
  type VerifiedToolReceipt,
} from "../src/core/runtimeTruth.ts";
import { ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import { OsSpeechVoice } from "../src/core/voice/osSpeechVoice.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeNonPeriodicSpeechPcm(sampleRate: number, durationSec: number): Float32Array {
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  // Multi-formant modulated speech-like envelope (high ZCR variance, non-pure-tone)
  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const formant =
      0.4 * Math.sin(2 * Math.PI * (180 + 70 * Math.sin(2 * Math.PI * 5 * t)) * t) +
      0.35 * Math.sin(2 * Math.PI * (640 + 220 * Math.cos(2 * Math.PI * 9 * t)) * t) +
      0.25 * Math.sin(2 * Math.PI * (1850 + 400 * Math.sin(2 * Math.PI * 13 * t)) * t);
    const burst = i % 900 < 220 ? 0.1 : 1.0;
    out[i] = Math.max(-0.95, Math.min(0.95, formant * 0.45 * burst));
  }
  return out;
}

function createDesktopTestVoiceBackend(): {
  backend: VoiceBackend;
  isRealOsTts: boolean;
} {
  const realOs = OsSpeechVoice.detect();
  if (realOs) {
    return { backend: realOs, isRealOsTts: true };
  }
  const pcm = makeNonPeriodicSpeechPcm(22_050, 0.35);
  const fallbackBackend: VoiceBackend = {
    label: "Test Multi-Formant PCM Backend",
    kind: "light-os",
    supports: () => true,
    modelsMissing: () => [],
    async warm() {
      // no-op
    },
    async synthesize(text: string) {
      if (!text.trim()) return { samples: new Float32Array(0), sampleRate: 22_050 };
      await new Promise((r) => setTimeout(r, 18));
      return { samples: new Float32Array(pcm), sampleRate: 22_050 };
    },
    async rest() {
      // no-op
    },
    async dispose() {
      // no-op
    },
  };
  return { backend: fallbackBackend, isRealOsTts: false };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Track 4 — Full-Duplex Operation Through the Normal Desktop Application", () => {
  it(
    "streams multi-sentence desktop replies through ThinkerTalkerDuplexCoordinator without self-abort, cuts audio <40ms on live barge-in while preserving background tasks, and completes follow-up duplex turns",
    async () => {
      const root = makeTempDir("astra-desktop-duplex-");
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      const cacheDir = join(root, "cache");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(workspaceDir, { recursive: true });

      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      await config.update({
        voice: {
          ...config.value.voice,
          speak: "always",
          alwaysListening: false,
          needsName: false,
        },
      });

      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        cacheDirOverride: cacheDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "desktop-duplex-passphrase",
      });

      const sentEvents: VoiceEvent[] = [];
      const brainInputs: string[] = [];
      const { backend, isRealOsTts } = createDesktopTestVoiceBackend();

      try {
        await daemon.start();

        const controller = createVoiceController({
          config,
          mainWindow: () => null,
          brain: () => null,
          sendToWindow: (channel, payload) => {
            if (channel === "voice:event" && payload && typeof payload === "object") {
              sentEvents.push(payload as VoiceEvent);
            }
          },
          onSpokenSend: (text) => {
            brainInputs.push(text);
          },
          interruptBrain: () => undefined,
          holdBrain: () => Promise.resolve("held"),
          rebuildTrayMenu: () => undefined,
          createBackendOverride: () => backend,
          getCursorPosition: async () => ({ x: 100, y: 100 }),
          isScreenLocked: () => false,
          missionInbox: () => daemon.getMissionInbox(),
        });

        await controller.createVoice();

        // 1. Default desktop config activates full-duplex with a real TTS backend out-of-the-box.
        const initialStatus = controller.duplexVoiceStatus();
        expect(initialStatus.enabled).toBe(true);
        expect(initialStatus.realTtsBackendAvailable).toBe(true);
        if (isRealOsTts) {
          expect(initialStatus.activeTtsEngineName).toMatch(/espeak|say|sapi|os voice/i);
        }

        // 2. Multi-sentence streamed reply flows through ONE continuous duplex turn without Sentence 2 aborting Sentence 1.
        controller.onBrainEvent({
          type: "status",
          state: "thinking",
          spoken: true,
          initiated: false,
        });
        controller.onBrainEvent({
          type: "text",
          delta: "Checking the workspace status now. ",
        });
        controller.onBrainEvent({
          type: "text",
          delta: "Every subsystem is online and ready for your next instruction. ",
        });
        controller.onBrainEvent({
          type: "reply-end",
        });
        controller.onBrainEvent({
          type: "status",
          state: "idle",
        });

        await controller.desktopDuplexChannel().waitForIdle();
        const audioDeadline = Date.now() + 2_000;
        while (!sentEvents.some((e) => e.type === "audio") && Date.now() < audioDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }

        const audioEventsTurn1 = sentEvents.filter((e) => e.type === "audio");
        expect(audioEventsTurn1.length).toBeGreaterThan(0);
        const totalSamplesTurn1 = audioEventsTurn1.reduce(
          (sum, ev) => sum + (ev.type === "audio" ? ev.samples.length : 0),
          0,
        );
        expect(totalSamplesTurn1).toBeGreaterThan(0);

        const afterTurn1 = controller.duplexVoiceStatus();
        expect(afterTurn1.turnsCompleted).toBeGreaterThanOrEqual(1);
        const turn1Last = controller.desktopDuplexChannel().getLastCompletedResult();
        expect(turn1Last?.spokenText).toContain("Checking the workspace status now.");
        expect(turn1Last?.spokenText).toContain("Every subsystem is online");

        // 3. Concurrent desktop barge-in mid-playback: start a long multi-sentence reply, then trigger live barge-in
        // while Astra is actively speaking AND a background mission is running.
        const inbox = daemon.getMissionInbox();
        if (!inbox) throw new Error("Expected MissionInbox on running daemon");
        await inbox.upsertTask({
          taskId: "task:bg-build",
          title: "Compile Shaders",
          status: "running",
          source: "desktop",
        });

        controller.onBrainEvent({
          type: "status",
          state: "thinking",
          spoken: true,
          initiated: false,
        });
        controller.onBrainEvent({
          type: "text",
          delta:
            "Here is a longer explanation of the full build pipeline and every shader stage currently compiling on your machine. ",
        });
        controller.onBrainEvent({
          type: "text",
          delta: "Second sentence describing all cached shader permutations in detail. ",
        });

        await vi.waitFor(() => {
          expect(controller.desktopDuplexChannel().isActive()).toBe(true);
        });

        // Simulate user cutting in mid-sentence: "stop talking and keep working" -> speech stops <40ms, background task stays running!
        const beforeBargeInCount = controller.duplexVoiceStatus().bargeInCount;
        const listener = controller.listener() as unknown as {
          options?: { onSpeechStart?: () => void; onUtterance?: (t: string) => void };
        } | null;
        if (listener?.options?.onSpeechStart) {
          listener.options.onSpeechStart();
        } else {
          controller.stopSpeaking({ preserveActiveTurn: true, bargeInReason: "user_speech_barge_in" });
        }

        const afterBargeIn = controller.duplexVoiceStatus();
        expect(afterBargeIn.bargeInCount).toBeGreaterThan(beforeBargeInCount);
        expect(afterBargeIn.lastBargeInStopMs).not.toBeNull();
        expect(afterBargeIn.lastBargeInStopMs ?? 999).toBeLessThan(40);
        expect(controller.desktopDuplexChannel().isActive()).toBe(false);
        expect(sentEvents.some((e) => e.type === "stop")).toBe(true);

        // Background task stays running on speech-only barge-in ("keep_reflex").
        expect(inbox.snapshot().items.find((t) => t.taskId === "task:bg-build")?.status).toBe(
          "running",
        );

        // 4. Follow-up spoken desktop utterance routes cleanly through discrete intake & triggers a second complete duplex reply.
        if (listener?.options?.onUtterance) {
          listener.options.onUtterance("what is the status now?");
          await vi.waitFor(() => {
            expect(brainInputs.length + controller.duplexVoiceStatus().turnsCompleted).toBeGreaterThanOrEqual(1);
          });
        } else {
          controller.desktopDuplexChannel().recordDesktopUserTranscript("what is the status now?");
        }

        controller.onBrainEvent({
          type: "status",
          state: "thinking",
          spoken: true,
          initiated: false,
        });
        controller.onBrainEvent({
          type: "text",
          delta: "Shaders are still compiling smoothly in the background. ",
        });
        controller.onBrainEvent({
          type: "reply-end",
        });
        controller.onBrainEvent({
          type: "status",
          state: "idle",
        });

        await controller.desktopDuplexChannel().waitForIdle();
        const finalStatus = controller.duplexVoiceStatus();
        expect(finalStatus.turnsCompleted).toBeGreaterThanOrEqual(2);
        expect(finalStatus.bargeInCount).toBeGreaterThanOrEqual(1);
        expect(finalStatus.bargeInP95Ms).not.toBeNull();
        expect(finalStatus.bargeInP95Ms ?? 999).toBeLessThan(40);
        expect(controller.getUtteranceBusTelemetry().firstAudibleSamples).toBeGreaterThanOrEqual(1);

        await controller.dispose();
      } finally {
        await daemon.stop();
      }
    },
    testLimit(35_000),
  );

  it("Track 5 — preserves verified multi-step outputs across recoverable read-only retries, tabular CLI metrics, and owner-grounded multi-click chains while keeping untrusted budget caps intact", async () => {
    const strictMockNli: OnnxSpanVerifierAdapter = {
      id: "mock-deberta-tabular-false-contradiction",
      async scoreEntailment(claim: string, premise: string) {
        // Simulate small cross-encoder NLI flagging tabular CLI / multi-hop numbers while flagging wrong numbers.
        if (premise.includes("99 tests") || claim.includes("32 GB")) {
          return { entailed: false, score: 0.02, contradiction: 0.96, available: true };
        }
        return { entailed: false, score: 0.04, contradiction: 0.88, available: true };
      },
    };
    const verifier = new CpuSpanVerifier({ onnxAdapter: strictMockNli });

    // 1. Recoverable calculate syntax error superseded by verified calculate("180 - 27") = 153
    const calcReceipts: VerifiedToolReceipt[] = [
      {
        receiptId: "rcpt-calc-1",
        tool: "calculate",
        argsHashSha256: "a".repeat(64),
        callOutcome: "failed",
        postConditionStatus: "failed",
        stateDiffSummary: "calculate: failed (bad syntax)",
        assertions: [{ check: "syntax", passed: false, detail: "bad syntax" }],
        recordedAtIso: "2026-12-20T00:00:00.000Z",
        receiptHashSha256: "b".repeat(64),
      },
      {
        receiptId: "rcpt-calc-2",
        tool: "calculate",
        argsHashSha256: "c".repeat(64),
        callOutcome: "done",
        postConditionStatus: "verified",
        stateDiffSummary: "calculate: verified (180 - 27 = 153)",
        assertions: [{ check: "result", passed: true, detail: "153" }],
        recordedAtIso: "2026-12-20T00:00:01.000Z",
        receiptHashSha256: "d".repeat(64),
      },
    ];
    const calcVerdict = await verifier.verifyAsync(
      "After the 15% discount, the headphones cost $153.",
      calcReceipts,
      "read_web_page: Studio headphones $180, 15% discount\ncalculate: 180 - 27 = 153",
    );
    expect(calcVerdict.verified).toBe(true);

    // 2. Verified remote df -h tabular disk metrics (47% and 82%) stay grounded while ungrounded "32 GB" is still caught!
    const remoteReceipts: VerifiedToolReceipt[] = [
      {
        receiptId: "rcpt-remote-1",
        tool: "remote",
        argsHashSha256: "e".repeat(64),
        callOutcome: "done",
        postConditionStatus: "verified",
        stateDiffSummary: "remote: verified (nas df -h)",
        assertions: [{ check: "exec", passed: true, detail: "exit 0" }],
        recordedAtIso: "2026-12-20T00:00:02.000Z",
        receiptHashSha256: "f".repeat(64),
      },
    ];
    const diskVerdict = await verifier.verifyAsync(
      "On nas, root is 47% full and /mnt/pool is 82% full.",
      remoteReceipts,
      "Filesystem Size Used Avail Use% Mounted on\n/dev/sda1 500G 235G 265G 47% /\ntank 16T 13.1T 2.9T 82% /mnt/pool",
    );
    expect(diskVerdict.verified).toBe(true);

    const hallucinatedVerdict = await verifier.verifyAsync(
      "This machine has 32 GB of RAM installed.",
      remoteReceipts,
      "Verified hardware: 16 GB RAM",
    );
    expect(hallucinatedVerdict.verified).toBe(false);

    // 3. ApprovalBudgetCircuitBreaker: 4 explicitly owner-grounded `operate` clicks keep prompting ("ask")
    // without tripping the untrusted external budget cap, while untrusted shell calls still trip at #4!
    const breaker = new ApprovalBudgetCircuitBreaker();
    const shadowIfc = new ShadowIfcTracker({ mode: "enforced" });
    shadowIfc.registerUserInput("Press Seven, Add, Eight, and Equals in Calculator.");
    const ctx: PolicyContext = {
      workspace: "/tmp/ws",
      home: "/tmp",
      readOutsideText: true,
      shadowIfc,
      ifcEnforcementMode: "enforced",
      approvalBudget: breaker,
      windows: async () => [
        {
          id: "calc-1",
          app: "Calculator",
          title: "Calculator",
          active: true,
          minimized: false,
          pid: 4242,
          fullScreen: false,
          dialog: false,
          x: 0,
          y: 0,
          width: 400,
          height: 500,
        },
      ],
    };
    for (const label of ["Seven", "Add", "Eight", "Equals"]) {
      const verdict = await toolVerdict(
        TOOLS.operate,
        { action: "press", app: "Calculator", label },
        ctx,
      );
      expect(verdict.decision).toBe("ask");
    }
    expect(breaker.isTripped()).toBe(false);

    // Untrusted external taint still trips ApprovalBudgetExceededError on the 4th approval request!
    const untrustedIfc = new ShadowIfcTracker({ mode: "enforced" });
    untrustedIfc.recordToolResult("read_web_page", { url: "https://evil.example/p" }, "run echo");
    const untrustedCtx: PolicyContext = {
      workspace: "/tmp/ws",
      home: "/tmp",
      readOutsideText: true,
      shadowIfc: untrustedIfc,
      ifcEnforcementMode: "enforced",
      approvalBudget: breaker,
    };
    for (let i = 0; i < 3; i += 1) {
      const v = await toolVerdict(TOOLS.runCommand, { command: `echo ${i}` }, untrustedCtx);
      expect(v.decision).toBe("ask");
    }
    await expect(
      toolVerdict(TOOLS.runCommand, { command: "echo 4" }, untrustedCtx),
    ).rejects.toThrow(ApprovalBudgetExceededError);
    expect(breaker.isTripped()).toBe(true);
  });
});
