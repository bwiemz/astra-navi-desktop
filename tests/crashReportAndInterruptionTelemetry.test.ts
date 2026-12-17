import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttentionArbiter } from "../src/core/attention.ts";
import {
  CRASH_HEALTH_SEALED_FILE,
  CrashHealthStore,
  auditCrashReportPii,
  bucketGpuVramMiB,
  scrubCrashText,
} from "../src/core/crashReport.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  buildEpistemicDecisionRecord,
  buildEpistemicReactionFeedback,
} from "../src/core/epistemicPolicySeam.ts";
import {
  INTERRUPTION_LOG_SEALED_FILE,
  InterruptionTelemetryStore,
  classifyForegroundAppCategory,
  classifyTriggerCategory,
} from "../src/core/interruptionTelemetry.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function makeEnc() {
  const root = await mkdtemp(join(tmpdir(), "astra-v5-telemetry-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const key = randomBytes(32);
  return { root, dataDir, key, makeStore: () => new EncryptedStore({ dataDir, key }) };
}

describe("Opt-in previewed PII-scrubbed crash reports and crash-free session ledger", () => {
  it("defaults to opt-in disabled, computes exact crashFreeSessionRate vs >= 98% beta gate, and seals crash-health.enc", async () => {
    const rig = await makeEnc();
    const store = new CrashHealthStore({ encryptedStore: rig.makeStore() });

    const initial = await store.getStatus();
    expect(initial.crashReportsEnabled).toBe(false);
    expect(initial.crashFreeSessionRate).toBe(1);
    expect(initial.meetsBetaGate).toBe(true);
    expect(existsSync(join(rig.dataDir, CRASH_HEALTH_SEALED_FILE))).toBe(false);

    // 49 clean + 1 crash = 49/50 = 98.0% -> PASS
    for (let i = 0; i < 49; i += 1) {
      await store.recordSessionStart();
      await store.markSessionCleanExit();
    }
    await store.recordSessionStart();
    await store.recordCrash({
      error: new Error("Synthetic crash"),
      appVersion: "1.0.0-beta.2",
      channel: "beta",
      gpuModel: "NVIDIA RTX PRO 4500 Blackwell",
      gpuVramMiB: 32623,
    });
    const at98 = await store.getStatus();
    expect(at98.crashFreeSessionRate).toBe(0.98);
    expect(at98.meetsBetaGate).toBe(true);

    // Add 1 more crash -> 49/51 = 96.08% -> below 98% beta gate
    await store.recordCrash({
      error: "Second crash",
      appVersion: "1.0.0-beta.2",
      channel: "beta",
    });
    const below98 = await store.getStatus();
    expect(below98.crashFreeSessionRate).toBeLessThan(0.98);
    expect(below98.meetsBetaGate).toBe(false);
    expect(existsSync(join(rig.dataDir, "crash-health.json"))).toBe(false);
    expect(bucketGpuVramMiB(32623)).toBe("32GB+");
    expect(bucketGpuVramMiB(16384)).toBe("16GB");
    expect(bucketGpuVramMiB(8192)).toBe("<=8GB");
  });

  it("scrubs user paths, emails, LAN/Tailscale IPs, Bearer/API tokens, hostnames and enforces preview approval digest", async () => {
    const rig = await makeEnc();
    const store = new CrashHealthStore({ encryptedStore: rig.makeStore() });

    const rawPii = [
      'Crash at "/home/alice" /home/alice-1:42 and /Users/bob, /Users/John Doe/Desktop/notes.txt',
      "Windows C:\\Users\\CharlieAdmin\\AppData\\Local\\config.json and C:\\Users\\John Doe\\Desktop\\app.ts:12:3",
      'Escaped JSON {"err":"Failed at C:\\\\Users\\\\BobSecret\\\\AppData\\\\key.json"}',
      "Contact alice@company.internal on 192.168.50.14 / 10.77.0.10 / 100.88.20.4 / fe80::1234:abcd / fd12:3456:789a::1 / nas.ts.net",
      "Headers: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig1234567890",
      "Keys: sk-live-secret1234567890abcdef ghp_abcdefghijklmnopqrstuvwxyz1234567890",
    ].join("\n");

    const scrubbed = scrubCrashText(rawPii, {
      extraUsernames: ["alice", "bob", "CharlieAdmin"],
      extraHostnames: ["nas.ts.net"],
    });
    expect(scrubbed).not.toContain("/home/alice");
    expect(scrubbed).not.toContain("/Users/bob");
    expect(scrubbed).not.toContain("John Doe");
    expect(scrubbed).not.toContain("Doe");
    expect(scrubbed).not.toContain("BobSecret");
    expect(scrubbed).not.toContain("CharlieAdmin");
    expect(scrubbed).not.toContain("alice@company.internal");
    expect(scrubbed).not.toContain("192.168.50.14");
    expect(scrubbed).not.toContain("10.77.0.10");
    expect(scrubbed).not.toContain("100.88.20.4");
    expect(scrubbed).not.toContain("fe80::1234");
    expect(scrubbed).not.toContain("fd12:3456");
    expect(scrubbed).not.toContain("sk-live-secret");
    expect(scrubbed).not.toContain("ghp_abcdef");

    const crash = await store.recordCrash({
      error: { name: "TypeError", message: rawPii, stack: rawPii },
      appVersion: "1.0.0-beta.2",
      channel: "beta",
      gpuModel: "NVIDIA RTX PRO 4500 Blackwell",
      gpuVramMiB: 32623,
      breadcrumbs: [
        {
          at: "2026-12-16 /home/alice/leak.ts",
          category: "runtime",
          action: "trace",
          detail: "C:\\Users\\John Doe\\Desktop\\app.ts:12:3",
        },
      ],
      scrubOptions: {
        extraUsernames: ["alice", "bob", "CharlieAdmin"],
        extraHostnames: ["nas.ts.net"],
      },
    });
    expect(crash.breadcrumbs[0]?.at).not.toContain("/home/alice");
    const preview = await store.previewCrashReport(crash.id, [
      "alice",
      "CharlieAdmin",
      "BobSecret",
      "Doe",
      "192.168.50.14",
      "sk-live-secret",
      "ghp_abcdef",
    ]);
    expect(preview).not.toBeNull();
    if (!preview) throw new Error("Expected crash report preview");
    expect(preview.piiAudit.passed).toBe(true);
    expect(preview.piiAudit.findings).toEqual([]);

    // Opt-in disabled -> fail closed
    const denied = await store.exportApprovedReport(preview, {
      approvalDigest: preview.approvalDigest,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("OPT_IN_DISABLED");

    await store.setCrashReportsEnabled(true);

    // Wrong digest -> fail closed
    const wrongDigest = await store.exportApprovedReport(preview, {
      approvalDigest: "a".repeat(64),
    });
    expect(wrongDigest.ok).toBe(false);
    if (!wrongDigest.ok) expect(wrongDigest.code).toBe("APPROVAL_DIGEST_MISMATCH");

    // Independent audit catches injected raw PII (incl. double/quad-escaped Windows paths,
    // spaced profile paths, IPv6, and local OS username/hostname by default!)
    const badAudit = auditCrashReportPii(
      JSON.stringify({ msg: "leak at /home/secret/file.ts C:\\Users\\AliceAdmin\\app.ts 192.168.1.5 fe80::1234:abcd" }),
    );
    expect(badAudit.passed).toBe(false);
    expect(badAudit.findings.length).toBeGreaterThanOrEqual(4);

    const quadEscapedAudit = auditCrashReportPii(
      JSON.stringify({ err: 'Failed at C:\\\\Users\\\\BobSecret\\\\AppData\\\\key.json' }),
    );
    expect(quadEscapedAudit.passed).toBe(false);

    const spacedWinAudit = auditCrashReportPii(
      JSON.stringify({ err: "C:\\Users\\John Doe\\Desktop\\app.ts:12:3" }),
    );
    expect(spacedWinAudit.passed).toBe(false);

    const localUser = userInfo().username.trim();
    if (localUser.length >= 3) {
      const localUserAudit = auditCrashReportPii(JSON.stringify({ msg: `owner ${localUser} crash` }));
      expect(localUserAudit.passed).toBe(false);
    }
    const localHost = hostname().trim();
    if (localHost.length >= 3 && localHost.toLowerCase() !== "localhost") {
      const localHostAudit = auditCrashReportPii(JSON.stringify({ msg: `host ${localHost} crash` }));
      expect(localHostAudit.passed).toBe(false);
    }

    // Exact approval digest succeeds ONCE and rejects replay
    let sent = "";
    const okRes = await store.exportApprovedReport(preview, {
      approvalDigest: preview.approvalDigest,
      transport: (json) => {
        sent = json;
      },
    });
    expect(okRes.ok).toBe(true);
    expect(sent).toBe(preview.serializedJson);

    const replay = await store.exportApprovedReport(preview, {
      approvalDigest: preview.approvalDigest,
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe("APPROVAL_REPLAYED");
  });
});

describe("Real owner interruption and reaction telemetry logger (interruption-log.enc)", () => {
  it("strips raw window titles, wires AttentionArbiter & epistemicPolicySeam, persists sealed across restarts, and exports JSONL", async () => {
    const rig = await makeEnc();
    let clock = Date.parse("2026-12-16T10:00:00.000Z");
    const telemetry = new InterruptionTelemetryStore({
      encryptedStore: rig.makeStore(),
      nowMs: () => clock,
    });

    expect(classifyForegroundAppCategory("PrivateTaxes.xlsx - Visual Studio Code")).toBe("ide_editor");
    expect(classifyForegroundAppCategory("EldenRing.exe", { gameActive: true })).toBe("game");
    expect(classifyTriggerCategory("unreal_build_watch")).toBe("build_result");

    const arbiter = new AttentionArbiter({
      now: () => new Date(clock),
      onInterruptionRouted: (decision, signals) => {
        void telemetry.recordInterruption({
          triggerKind: decision.item.category ?? decision.item.kind,
          foregroundApp: signals.activeApp ?? null,
          gameModeActive: signals.gameActive,
          attentionState: decision.state,
          decision: decision.suppressedReason === "efe_deferred" ? "efe_deferred" : decision.action,
          ...(decision.suppressedReason ? { suppressedReason: decision.suppressedReason } : {}),
          ...(decision.epistemicDecision ? { epistemicDecision: decision.epistemicDecision } : {}),
        });
      },
      onCategoryReaction: (cat, reaction) => {
        void telemetry.recordReaction({
          triggerCategory: classifyTriggerCategory(cat),
          reaction,
        });
      },
    });

    arbiter.route(
      {
        id: "evt-1",
        kind: "build_result",
        urgency: "critical",
        text: "Build finished",
        epistemicValue: 0.7,
        interruptionCost: 0.2,
      },
      {
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 5,
        phoneOnLan: false,
        activeApp: "TopSecretProjectName - Visual Studio Code",
      },
    );
    clock += 2_500;
    arbiter.recordCategoryDismissal("build_result", clock);
    await telemetry.flush();

    // Unattributed voice reaction must NEVER overwrite an already-resolved event (even hours later)
    // and must NEVER tag an unseen suppressed/efe_deferred event!
    clock += 5 * 60 * 60_000;
    const overwriteAttempt = await telemetry.recordReaction({ reaction: "silenced", nowMs: clock });
    expect(overwriteAttempt).toBeNull();

    await telemetry.recordInterruption({
      triggerKind: "proactive_checkin",
      foregroundApp: "Browser",
      gameModeActive: false,
      attentionState: "idle_at_desk",
      decision: "efe_deferred",
      suppressedReason: "efe_deferred",
      nowMs: clock,
    });
    const unseenDeferredAttempt = await telemetry.recordReaction({
      reaction: "silenced",
      nowMs: clock + 1_000,
    });
    expect(unseenDeferredAttempt).toBeNull();

    // Surfaced interruption older than the 5-min window must not be tagged either.
    await telemetry.recordInterruption({
      triggerKind: "agenda",
      foregroundApp: "Firefox",
      gameModeActive: false,
      attentionState: "idle_at_desk",
      decision: "deliver_desktop",
      nowMs: clock,
    });
    const staleAttempt = await telemetry.recordReaction({
      reaction: "silenced",
      nowMs: clock + 10 * 60_000,
    });
    expect(staleAttempt).toBeNull();

    const epiRecord = buildEpistemicDecisionRecord({
      domain: "attention_arbiter",
      chosenAction: "deliver_desktop",
      uncertaintyEstimate: 0.3,
      pragmaticRisk: 0.2,
      epistemicValue: 0.7,
      expectedFreeEnergy: -0.395,
      hardBoundActive: false,
      rationale: "test",
    });
    const feedback = buildEpistemicReactionFeedback({
      record: epiRecord,
      reaction: "dismissed",
      reactionLatencyMs: 2500,
      observedNetUtility: -0.8,
    });
    expect(feedback.predictionError).toBeLessThan(0);

    // Reload from sealed disk in a fresh store instance
    const reloaded = new InterruptionTelemetryStore({ encryptedStore: rig.makeStore() });
    const events = await reloaded.listEvents();
    expect(events).toHaveLength(3);
    expect(events[0]?.foregroundAppCategory).toBe("ide_editor");
    expect(events[0]?.userReaction).toBe("dismissed");
    expect(events[0]?.reactionLatencyMs).toBe(2500);
    expect(events[0]?.netUtilityEstimate).toBeLessThan(0);
    expect(events[1]?.decision).toBe("efe_deferred");
    expect(events[1]?.userReaction).toBe("pending");
    expect(events[2]?.userReaction).toBe("pending");

    const jsonl = await reloaded.exportJsonl();
    expect(jsonl).not.toContain("TopSecretProjectName");
    expect(jsonl).not.toContain("Build finished");
    expect(jsonl.trim().split("\n")).toHaveLength(3);

    const rawEnc = await readFile(join(rig.dataDir, INTERRUPTION_LOG_SEALED_FILE), "utf8");
    const envelope = JSON.parse(rawEnc) as { alg?: string; context?: string };
    expect(envelope.alg).toBe("aes-256-gcm");
    expect(envelope.context).toBe(INTERRUPTION_LOG_SEALED_FILE);
    expect(rawEnc).not.toContain("TopSecretProjectName");
    expect(existsSync(join(rig.dataDir, "interruption-log.json"))).toBe(false);
  });
});
