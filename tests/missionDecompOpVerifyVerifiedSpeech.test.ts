import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => tmpdir(),
    isPackaged: false,
  },
}));
import { ConfigStore } from "../src/core/config.ts";
import { DurableHtnEngine, decomposeNaturalLanguageGoal } from "../src/core/durableHtnEngine.ts";
import { createRealHtnLeafExecutor } from "../src/core/durableHtnWorkers.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { verifySurfaceActionClaimsSync } from "../src/core/unifiedActionVerification.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 1 — Goal-Driven Mission Decomposition, Operation-Specific Verification & Verified Incremental Speech", () => {
  it(
    "1. Goal-driven mission decomposition: converts natural-language objectives into concrete executable, verifiable plans with 0 skipped steps",
    async () => {
      const root = makeTempDir("astra-goal-decomp-");
      const dataDir = join(root, "data");
      const wsDir = join(root, "ws");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(join(wsDir, "notes.txt"), "astra_target: alpha readiness check\n", "utf8");

      const server = createServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end("missing");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
      const healthUrl = `http://127.0.0.1:${addr.port}/health`;

      try {
        const goal = `Inspect workspace for "astra_target", write a report to reports/status.md with "Mission verified output", run \`node -e "console.log('MISSION_CMD_OK')"\`, and verify ${healthUrl}.`;
        const plan = decomposeNaturalLanguageGoal({
          goal,
          workspaceRoots: [wsDir],
        });

        expect(plan.nodes.length).toBe(5);
        expect(plan.verificationCriteria.length).toBe(5);
        expect(plan.nodes.map((n) => n.capability)).toEqual([
          "read_only_research",
          "CodeAct",
          "ui_verify",
          "build_fix",
          "ui_verify",
        ]);

        const enc = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 0x21) });
        const engine = new DurableHtnEngine({ dataDir, encryptedStore: enc });
        await engine.createMission({
          missionId: "m-nl-exec",
          title: "Natural-Language Goal Mission",
          goal,
          approvedByUser: true,
          maxDurationMs: 60 * 60_000,
          maxTokens: 100_000,
          maxLanCalls: 10,
          maxRetriesPerNode: 2,
          allowedWriteRoots: [wsDir],
        });

        const executor = createRealHtnLeafExecutor();
        const approvalParks: string[] = [];
        let last = await engine.stepMission("m-nl-exec", executor);
        let guard = 0;
        while (
          (last.state === "RUNNING" ||
            last.state === "READY" ||
            last.state === "AWAITING_USER_APPROVAL") &&
          guard < 16
        ) {
          if (last.state === "AWAITING_USER_APPROVAL" && last.mission.pendingApprovalNodeId) {
            const pendingId = last.mission.pendingApprovalNodeId;
            approvalParks.push(pendingId);
            // Pre-execution invariant: report file MUST NOT exist before explicit user approval!
            if (pendingId.includes("write-file")) {
              expect(existsSync(join(wsDir, "reports/status.md"))).toBe(false);
            }
            await engine.resolveApproval("m-nl-exec", pendingId, "approve");
          }
          last = await engine.stepMission("m-nl-exec", executor);
          guard += 1;
        }

        // Every mutating file op and command step parked for approval BEFORE executing.
        expect(approvalParks.length).toBe(2);
        expect(last.state).toBe("COMPLETED");
        expect(last.mission.nodes.every((n) => n.state === "completed")).toBe(true);
        expect(last.mission.nodes.some((n) => n.state === "skipped")).toBe(false);
        expect(existsSync(join(wsDir, "reports/status.md"))).toBe(true);
        expect(readFileSync(join(wsDir, "reports/status.md"), "utf8")).toContain(
          "Mission verified output",
        );

        // External publish/deploy goal parks cleanly in AWAITING_USER_APPROVAL
        const pubPlan = decomposeNaturalLanguageGoal({
          goal: "Audit workspace and publish the release to npm",
          workspaceRoots: [wsDir],
        });
        expect(pubPlan.nodes.some((n) => n.irreversibleGate === true)).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    testLimit(20_000),
  );

  it(
    "2. Operation-specific action verification: requires matching evidence for every individual claimed action even when another verified receipt exists",
    () => {
      const writeReceipt = buildToolReceiptsFromCalls([
        {
          tool: "write_file",
          input: JSON.stringify({ path: "notes.md", content: "hello" }),
          result: "Wrote notes.md (5 bytes).",
          outcome: "done",
          asked: false,
          ms: 4,
        },
      ]);

      const unverifiedMultiActionClaims = [
        "I saved notes.md and added the meeting to your calendar.",
        "I saved notes.md and submitted the form.",
        "I saved notes.md and merged the PR.",
        "I saved notes.md and backed up the database.",
        "I saved notes.md and revoked the API key.",
        "I saved notes.md and cleared the cache.",
        "I saved notes.md and published the release.",
        "I saved notes.md and uninstalled redis.",
        "I saved notes.md and restarted Redis.",
      ];

      const spanVerifier = new CpuSpanVerifier({ language: "en" });
      for (const claimText of unverifiedMultiActionClaims) {
        const span = spanVerifier.verifySync(claimText, writeReceipt);
        expect(span.verified, `CpuSpanVerifier must reject: ${claimText}`).toBe(false);

        for (const surface of ["chat", "voice", "mission"] as const) {
          const unified = verifySurfaceActionClaimsSync({
            surface,
            text: claimText,
            receipts: writeReceipt,
          });
          expect(unified.verified, `Unified verifier (${surface}) must reject: ${claimText}`).toBe(
            false,
          );
          expect(unified.guarded).toBe(true);
        }
      }

      // When ALL claimed individual operations have matching verified receipts, verification passes cleanly:
      const fullReceipts = buildToolReceiptsFromCalls([
        {
          tool: "write_file",
          input: JSON.stringify({ path: "notes.md", content: "hello" }),
          result: "Wrote notes.md (5 bytes).",
          outcome: "done",
          asked: false,
          ms: 4,
        },
        {
          tool: "agenda",
          input: JSON.stringify({ action: "add", title: "Standup" }),
          result: "Added Standup to calendar.",
          outcome: "done",
          asked: false,
          ms: 6,
        },
        {
          tool: "submit_form",
          input: JSON.stringify({ form: "release-checklist" }),
          result: "Submitted release-checklist form.",
          outcome: "done",
          asked: false,
          ms: 7,
        },
      ]);
      const validCombined = verifySurfaceActionClaimsSync({
        surface: "chat",
        text: "I saved notes.md, added the meeting to your calendar, and submitted the form.",
        receipts: fullReceipts,
      });
      expect(validCombined.verified).toBe(true);
      expect(validCombined.guarded).toBe(false);
    },
  );

  it(
    "3. Verified incremental speech: streams safe sub-sentence clauses live through ReceiptBoundUtteranceBus while blocking unreceipted claim tokens before TTS",
    async () => {
      const root = makeTempDir("astra-verified-inc-speech-");
      const config = new ConfigStore(join(root, "config.json"));
      await config.load();
      await config.update({
        voice: {
          ...config.value.voice,
          speak: "always",
          duplexVoice: {
            enabled: true,
            bargeIn: true,
            speechEndpointUrl: "",
            hibikiMimiByoOptIn: false,
            noisyRoomAutoFallback: true,
            preferredTalkerMode: "auto",
          },
        },
      });

      const spokenTexts: string[] = [];
      const fakeVoiceBackend = {
        label: "test-verified-pcm",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async (text: string) => {
          spokenTexts.push(text);
          return { samples: new Float32Array(1600).fill(0.2), sampleRate: 24_000 };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      };

      const sentEvents: VoiceEvent[] = [];
      const utteranceBus = new ReceiptBoundUtteranceBus({ unreceiptedPolicy: "block" });
      const controller = createVoiceController({
        config,
        sendToWindow: (ch, ev) => {
          if (ch === "voice:event" && ev && typeof ev === "object") {
            sentEvents.push(ev as VoiceEvent);
          }
        },
        mainWindow: () => null,
        brain: () => null,
        onSpokenSend: () => undefined,
        interruptBrain: () => undefined,
        rebuildTrayMenu: () => undefined,
        createBackendOverride: () => fakeVoiceBackend,
        utteranceBus,
      });

      try {
        await controller.createVoice();
        // Turn 1: Mix a safe non-claim opening clause + an UNRECEIPTED false action claim streamed token-by-token!
        controller.onBrainEvent({
          type: "status",
          state: "thinking",
          spoken: true,
          initiated: false,
        });

        for (const tok of ["Good ", "morning, ", "Captain — ", "checking ", "in, "]) {
          controller.onBrainEvent({ type: "text", delta: tok });
        }
        // Safe non-claim clause must begin emitting PCM audio BEFORE the reply completes!
        const audioDeadline = Date.now() + 1_500;
        while (!sentEvents.some((e) => e.type === "audio") && Date.now() < audioDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(sentEvents.some((e) => e.type === "audio")).toBe(true);

        // Now stream an unreceipted false completion claim token-by-token (zero tool receipts!):
        for (const tok of ["I ", "added ", "that ", "to ", "your ", "calendar ", "and ", "restarted ", "Redis."]) {
          controller.onBrainEvent({ type: "text", delta: tok });
        }
        controller.onBrainEvent({ type: "reply-end" });
        controller.onBrainEvent({ type: "status", state: "idle" });
        await controller.desktopDuplexChannel().waitForIdle();

        const incTelemetry = controller.desktopDuplexChannel().getIncrementalStreamingTelemetry();
        expect(incTelemetry.liveTokenStreamingTurns).toBeGreaterThanOrEqual(1);
        expect(incTelemetry.verifiedIncrementalChunksEmitted).toBeGreaterThanOrEqual(1);
        expect(incTelemetry.unverifiedIncrementalChunksBlocked).toBeGreaterThanOrEqual(1);

        const busTelemetry = utteranceBus.getTelemetry();
        expect(busTelemetry.submissions).toBeGreaterThanOrEqual(2);
        expect(busTelemetry.blockedUnreceipted).toBeGreaterThanOrEqual(1);

        // Critical invariant: ZERO unverified claim tokens ever reached TTS synthesis!
        const joinedSpoken = spokenTexts.join(" ");
        expect(joinedSpoken).toContain("Good morning");
        expect(joinedSpoken).not.toMatch(/calendar|restarted\s+Redis/i);
      } finally {
        await controller.dispose();
      }
    },
    testLimit(20_000),
  );
});
