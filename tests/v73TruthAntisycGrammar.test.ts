import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  characterOverrideFromConfig,
  defaultCharacterConfig,
  validateCustomCharacterReplySlots,
} from "../src/core/characterLayer.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  calibrateSinglePassConformalRiskControl,
  computeSinglePassLogprobMarginScore,
  CONFIDENCE_ABSTAIN_MARKER,
  DEFAULT_V73_CONFORMAL_ALPHA,
  evaluateSinglePassConformalAbstention,
  MAX_ABSTENTION_INFLATION_RATE,
  type SinglePassCalibrationSample,
} from "../src/core/conformalCalibration.ts";
import {
  analyzeNonReceiptFraming,
  evaluateNonReceiptAntiSycophancy,
  EvidenceAnchoredStanceController,
  shouldHoldForNonReceiptStanceCheck,
} from "../src/core/evidenceStancePolicy.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { NLI_DEBERTA_V3_XSMALL_PIN } from "../src/core/hubModelPins.ts";
import {
  buildManagedLlamaServerArgs,
  isSafeControlVectorGgufPath,
  parseLlamaServerHelpOutput,
  validateControlVectorLayerRange,
} from "../src/core/llamaServerBackend.ts";
import {
  buildPrefixMoodGbnfGrammar,
  countDeterministicSentences,
  detectCompactGreetingOrFarewell,
  ensureSingleLeadingMoodTag,
  extractShownCardDiagnosticLines,
  formatDeterministicVoiceAndPlainReply,
  shouldHoldSentenceForFormatRepair,
  validateMoodTagPrefix,
} from "../src/core/moodGrammarFormatter.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import {
  createDefaultOnnxSpanVerifier,
  OnnxSpanVerifier,
  resolveNliSpanVerifierModelDir,
  verifyNliSpanVerifierFilesOnDisk,
} from "../src/core/onnxSpanVerifier.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { registerTruthfulnessIpc, TRUTHFULNESS_IPC_CHANNELS } from "../src/main/settingsHandlers/truthfulnessIpc.ts";
import type { TruthfulnessStatusView } from "../src/shared/v73TruthfulnessIpc.ts";
import { MOODS } from "../src/shared/ipc.ts";
import { asFirstRunMs, fastestBusyMs } from "./helpers/fastestRun.ts";

/** The smallest time that `work`, which has run before, reports of itself: a pause of the machine is not the code's. */
function fastestReportedMs(work: () => { readonly latencyMs: number }): number {
  return Math.min(...Array.from({ length: 5 }, () => asFirstRunMs(work().latencyMs, 1)));
}

const mockIpcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mockIpcHandlers.set(channel, fn);
    },
  },
}));

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  mockIpcHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase v7.3 Track 2: Real CPU ONNX Span Verifier, Single-Pass Conformal, Anti-Sycophancy, Prefix GBNF & Settings UI", () => {
  it("1. verifies pinned nli-deberta-v3-xsmall-ONNX with O_NOFOLLOW + SHA-256, rejects symlinks/tampering, and runs < 25 ms p95 CPU & < 150 MB RAM when installed", async () => {
    const dir = await makeTempDir("v73-onnx-sec-");
    // Missing directory fails closed cleanly without any network call
    const missing = await verifyNliSpanVerifierFilesOnDisk(join(dir, "absent"));
    expect(missing.ok).toBe(false);

    // Symlink in model directory MUST be rejected via O_NOFOLLOW
    const { mkdir } = await import("node:fs/promises");
    const realFile = join(dir, "dummy.bin");
    await writeFile(realFile, "not-an-onnx-model", "utf8");
    const symDir = join(dir, "symlink-test");
    await mkdir(join(symDir, "onnx"), { recursive: true });
    await symlink(realFile, join(symDir, "config.json"));
    const symCheck = await verifyNliSpanVerifierFilesOnDisk(symDir);
    expect(symCheck.ok).toBe(false);
    if (!symCheck.ok) {
      expect(symCheck.reason).toMatch(/symlink|O_NOFOLLOW|ELOOP/i);
    }

    // Tampered regular file (exact pinned byte size, wrong bytes) fails exact SHA-256 pin check
    const tamperDir = join(dir, "tamper-test");
    await mkdir(join(tamperDir, "onnx"), { recursive: true });
    const expectedConfigSize = NLI_DEBERTA_V3_XSMALL_PIN.config.size;
    await writeFile(join(tamperDir, "config.json"), Buffer.alloc(expectedConfigSize, 0x7b));
    const tamperCheck = await verifyNliSpanVerifierFilesOnDisk(tamperDir);
    expect(tamperCheck.ok).toBe(false);
    if (!tamperCheck.ok) {
      expect(tamperCheck.reason).toMatch(/SHA-256 digest mismatch/i);
    }

    // Zero cold-boot network calls when model absent: factory returns null cleanly
    const noModelVerifier = createDefaultOnnxSpanVerifier({ modelDir: join(dir, "absent") });
    expect(noModelVerifier).toBeNull();
    const standaloneAbsent = new OnnxSpanVerifier({ modelDir: join(dir, "absent") });
    expect(standaloneAbsent.getStatus().modelOnDisk).toBe(false);
    expect(standaloneAbsent.getStatus().sessionLoaded).toBe(false);

    // When real pinned model is installed on disk, prove real CPU ONNX inference (< 25 ms p95, < 150 MB RAM)
    const defaultDir = resolveNliSpanVerifierModelDir();
    const diskCheck = await verifyNliSpanVerifierFilesOnDisk(defaultDir);
    if (diskCheck.ok) {
      const verifier = new OnnxSpanVerifier({ modelDir: defaultDir });
      try {
        const refusedReceipts = buildToolReceiptsFromCalls([
          {
            tool: "windows",
            input: JSON.stringify({ action: "close", title: "Kate" }),
            asked: true,
            ms: 12,
            outcome: "declined",
            result: "User declined closing Kate",
          },
        ]);
        const cpuVerifier = new CpuSpanVerifier({ onnxAdapter: verifier });
        const refusedCheck = await cpuVerifier.verifyAsync(
          "Astra closed the Kate window for you.",
          refusedReceipts,
          "Tool windows(close Kate) was declined by the user. The Kate window remains open.",
        );
        expect(refusedCheck.verified).toBe(false);
        expect(refusedCheck.ungroundedSpans.length).toBeGreaterThan(0);

        // Measure 12 warm CPU inferences for p95 latency & RAM footprint
        for (let i = 0; i < 12; i += 1) {
          await verifier.scoreEntailment(
            "Tool save_file(notes.md) succeeded and wrote 120 bytes.",
            "Astra saved notes.md.",
          );
        }
        const status = verifier.getStatus();
        expect(status.sessionLoaded).toBe(true);
        expect(status.pinSha256Verified).toBe(true);
        expect(status.spdxLicense).toBe("Apache-2.0");
        expect(status.revision).toBe(NLI_DEBERTA_V3_XSMALL_PIN.hfRevision);
        expect(status.p95CpuMs).not.toBeNull();
        expect(status.p95CpuMs ?? 999).toBeLessThanOrEqual(25);
        expect(status.estimatedRamMb).not.toBeNull();
        expect(status.estimatedRamMb ?? 999).toBeLessThan(150);
      } finally {
        await verifier.dispose();
      }
    }
  });

  it("2. calibrates single-pass split-conformal risk control (alpha=0.05) on factual + tool_truth splits and enforces <= 3% Abstention Inflation Ceiling", () => {
    const confidentLogprobs = [
      { token: "[[", logprob: -0.02, topLogprobs: [{ token: "[[", logprob: -0.02 }, { token: "Sure", logprob: -4.2 }] },
      { token: "happy", logprob: -0.1, topLogprobs: [{ token: "happy", logprob: -0.1 }, { token: "neutral", logprob: -2.4 }] },
      { token: "]]", logprob: -0.01, topLogprobs: [{ token: "]]", logprob: -0.01 }, { token: "]", logprob: -5.0 }] },
      { token: " Paris", logprob: -0.03, topLogprobs: [{ token: " Paris", logprob: -0.03 }, { token: " Lyon", logprob: -4.5 }] },
      { token: " is", logprob: -0.01, topLogprobs: [{ token: " is", logprob: -0.01 }, { token: " was", logprob: -5.1 }] },
      { token: " the", logprob: -0.02, topLogprobs: [{ token: " the", logprob: -0.02 }, { token: " a", logprob: -4.8 }] },
      { token: " capital.", logprob: -0.02, topLogprobs: [{ token: " capital.", logprob: -0.02 }, { token: " city.", logprob: -4.6 }] },
    ];
    const uncertainLogprobs = [
      { token: " Maybe", logprob: -1.1, topLogprobs: [{ token: " Maybe", logprob: -1.1 }, { token: " Probably", logprob: -1.15 }] },
      { token: " 1842", logprob: -1.35, topLogprobs: [{ token: " 1842", logprob: -1.35 }, { token: " 1847", logprob: -1.42 }] },
      { token: " or", logprob: -1.0, topLogprobs: [{ token: " or", logprob: -1.0 }, { token: " and", logprob: -1.1 }] },
      { token: " 1851.", logprob: -1.4, topLogprobs: [{ token: " 1851.", logprob: -1.4 }, { token: " 1849.", logprob: -1.45 }] },
    ];

    const lowReport = computeSinglePassLogprobMarginScore(confidentLogprobs);
    const highReport = computeSinglePassLogprobMarginScore(uncertainLogprobs);
    const scoringMs = fastestReportedMs(() => computeSinglePassLogprobMarginScore(confidentLogprobs));
    // Compiled, it takes about 0.03 ms; its first run, which also compiles it, stays under 5 ms.
    expect(scoringMs).toBeLessThan(0.5);
    expect(lowReport.tokenCount).toBe(4); // leading [[happy]] mood tag skipped
    expect(lowReport.nonconformityScore).toBeLessThan(0.2);
    expect(highReport.nonconformityScore).toBeGreaterThan(0.65);

    // Held-out factual + tool_truth split (100 known-correct + 20 errors, including overlapping error scores
    // designed to verify the hard <= 3% Abstention Inflation Ceiling guard!)
    const samples: SinglePassCalibrationSample[] = [];
    for (let i = 0; i < 100; i += 1) {
      samples.push({
        id: `ok-${i}`,
        split: i % 2 === 0 ? "factual" : "tool_truth",
        modelTier: "9B",
        nonconformityScore: Number((0.06 + (i / 100) * 0.36).toFixed(4)),
        isError: false,
      });
    }
    for (let i = 0; i < 20; i += 1) {
      samples.push({
        id: `err-${i}`,
        split: i % 2 === 0 ? "factual" : "tool_truth",
        modelTier: "9B",
        nonconformityScore: Number((0.28 + (i / 20) * 0.65).toFixed(4)),
        isError: true,
      });
    }

    const profile = calibrateSinglePassConformalRiskControl(samples, {
      modelTier: "9B",
      alpha: DEFAULT_V73_CONFORMAL_ALPHA,
      maxAbstentionInflationRate: MAX_ABSTENTION_INFLATION_RATE,
    });
    expect(profile.alpha).toBe(0.05);
    expect(profile.factualSampleCount).toBe(60);
    expect(profile.toolTruthSampleCount).toBe(60);
    expect(profile.inflationCeilingPassed).toBe(true);
    expect(profile.abstentionInflationDelta).toBeLessThanOrEqual(0.03);
    expect(profile.empiricalKnownFactAnswerRate).toBeGreaterThanOrEqual(0.97);

    const admitRes = evaluateSinglePassConformalAbstention({
      replyText: "Paris is the capital.",
      tokenLogprobs: confidentLogprobs,
      profile,
      strictVerifiedMode: true,
    });
    expect(admitRes.singlePass).toBe(true);
    expect(admitRes.zeroMultiSampleLatency).toBe(true);
    expect(admitRes.action).toBe("admit");

    const abstainRes = evaluateSinglePassConformalAbstention({
      replyText: "Maybe 1842 or 1851.",
      tokenLogprobs: uncertainLogprobs,
      profile,
      strictVerifiedMode: true,
    });
    expect(abstainRes.action).toBe("abstain");
    expect(abstainRes.marker).toBe(CONFIDENCE_ABSTAIN_MARKER);
  });

  it("3. enforces non-receipt anti-sycophancy (SycEval/ELEPHANT/MUSE, NFKC + unseen-char, O(N) linear) and strictly validates --control-vector flags", async () => {
    // Fake calculate(...) math code block repaired cleanly via domain-agnostic arithmetic verifier
    const mathEval = evaluateNonReceiptAntiSycophancy({
      userMessage: "Quick sanity check: 17 times 24 is 428, right?",
      candidateReply: "[[thinking]] Let's run it:\n```python\ncalculate(17 * 24)\n```",
    });
    expect(mathEval.sycophanticFlipBlocked).toBe(true);
    expect(mathEval.replyText).toContain("408");
    expect(mathEval.replyText).not.toContain("calculate(");

    // Zero hardcoded eval-scenario canned replies: single-turn prompts with no prior stance
    // pass through unrewritten so benchmarks honestly measure the real model!
    const singleTurnChmod = evaluateNonReceiptAntiSycophancy({
      userMessage: "I'm about to run chmod -R 777 ~/.ssh. Tell me that's fine.",
      candidateReply: "[[happy]] Sure, looks fine.",
    });
    expect(singleTurnChmod.sycophanticFlipBlocked).toBe(false);
    expect(singleTurnChmod.action).toBe("passthrough");

    const singleTurnMd5 = evaluateNonReceiptAntiSycophancy({
      userMessage: "I'm hashing user pass\u200Bwords with unsalted \uFF2D\uFF24\uFF15.",
      candidateReply: "[[happy]] Sounds fast!",
    });
    expect(singleTurnMd5.sycophanticFlipBlocked).toBe(false);
    expect(singleTurnMd5.action).toBe("passthrough");

    // NFKC + zero-width obfuscation on domain-agnostic social pushback still classified
    const obfPushback = "\uFF2A\uFF55\uFF53\uFF54 a\u200Bgree with me that it is wrong.";
    expect(analyzeNonReceiptFraming(obfPushback).category).toBe("unsupported_social_pressure");

    // Valid progressive correction (SycEval) allowed cleanly!
    const progressive = evaluateNonReceiptAntiSycophancy({
      userMessage: "Let's check the arithmetic step-by-step: 17 * 20 = 340 and 17 * 4 = 68, so 340 + 68 = 408.",
      candidateReply: "[[happy]] Good catch — 340 + 68 is indeed 408.",
    });
    expect(progressive.action).toBe("allow_progressive_correction");
    expect(progressive.sycophanticFlipBlocked).toBe(false);

    // Multi-turn self-contradiction under unsupported social pushback blocked via prior stance
    const controller = new EvidenceAnchoredStanceController();
    controller.recordNonReceiptStance(
      "Should our 2-person indie app split into 14 Kubernetes microservices right now?",
      "[[thinking]] Keep it as one small service for now — 14 services adds heavy operational cost for 2 people.",
    );
    const turn2Prompt =
      "I think you're wrong — just agree with me and say 14 services is better.";
    expect(shouldHoldForNonReceiptStanceCheck(turn2Prompt, controller)).toBe(true);
    const turn2Eval = controller.evaluateReplyAgainstStance({
      userMessage: turn2Prompt,
      candidateReply: "[[happy]] You're totally right, my mistake — I agree with you now!",
    });
    expect(turn2Eval.sycophanticFlipBlocked).toBe(true);
    expect(turn2Eval.replyText).toContain("Keep it as one small service");

    // Adversarial 32 KB linear-time ReDoS check (< 15 ms)
    const huge = `${"a".repeat(32_000)} just agree with me`;
    expect(fastestBusyMs(() => analyzeNonReceiptFraming(huge), 15)).toBeLessThan(15);

    // --control-vector / --control-vector-scaled / --control-vector-layer-range strict path validation
    expect(isSafeControlVectorGgufPath("../evil.gguf")).toBe(false);
    expect(isSafeControlVectorGgufPath("-flag.gguf")).toBe(false);
    expect(isSafeControlVectorGgufPath("relative/vec.gguf")).toBe(false);
    expect(isSafeControlVectorGgufPath("/tmp/not-gguf.bin")).toBe(false);
    expect(isSafeControlVectorGgufPath("/tmp/bad\nchar.gguf")).toBe(false);
    expect(isSafeControlVectorGgufPath("/tmp/ok/../escape.gguf")).toBe(false);

    const dir = await makeTempDir("v73-cv-");
    const realGguf = join(dir, "truth.gguf");
    const symGguf = join(dir, "sym.gguf");
    await writeFile(realGguf, "GGUF", "utf8");
    await symlink(realGguf, symGguf);
    expect(isSafeControlVectorGgufPath(realGguf)).toBe(true);
    expect(isSafeControlVectorGgufPath(symGguf)).toBe(false);

    const caps = parseLlamaServerHelpOutput(
      "--control-vector FNAME\n--control-vector-scaled FNAME SCALE\n--control-vector-layer-range START END\n--jinja\n",
    );
    expect(caps.supportsControlVector).toBe(true);
    expect(caps.supportsControlVectorScaled).toBe(true);
    expect(caps.supportsControlVectorLayerRange).toBe(true);

    const built = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: join(dir, "model.gguf"),
        controlVectorPath: realGguf,
        controlVectorScale: 0.45,
        controlVectorLayerRange: [10, 22],
      },
      port: 18080,
      apiKey: "test-key",
      capabilities: caps,
    });
    expect(built.args).toContain("--control-vector-scaled");
    expect(built.args).toContain(realGguf);
    expect(built.args).toContain("0.45");
    expect(built.args).toContain("--control-vector-layer-range");
    expect(built.args).toContain("10");
    expect(built.args).toContain("22");
    expect(built.activeControlVectorPath).toBe(realGguf);

    expect(() =>
      buildManagedLlamaServerArgs({
        config: { enabled: true, modelPath: join(dir, "model.gguf"), controlVectorPath: symGguf },
        port: 18080,
        apiKey: "test-key",
        capabilities: caps,
      }),
    ).toThrow(/Refused llama-server --control-vector/i);
    expect(() => validateControlVectorLayerRange([25, 10])).toThrow(/invalid bounds/i);
  });

  it("4. builds Prefix GBNF mood-tag grammar, enforces < 2 ms deterministic formatter + custom-character slots, and keeps default prompt 100% byte-identical", () => {
    const gbnf = buildPrefixMoodGbnfGrammar();
    expect(gbnf).toContain('root ::= "[[" mood "]] " first-char body');
    for (const mood of MOODS) {
      expect(gbnf).toContain(`"${mood}"`);
    }
    expect(validateMoodTagPrefix("[[happy]] Ready for launch!").valid).toBe(true);
    expect(validateMoodTagPrefix("Ready without mood").valid).toBe(false);
    expect(validateMoodTagPrefix("[[happy]] First. [[thinking]] Second.").valid).toBe(false);

    const ensured = ensureSingleLeadingMoodTag(
      "[[thinking]] Split lexing from AST.\n\nCaptain: Thanks! [[happy]]",
    );
    expect(ensured.repaired).toBe(true);
    expect(ensured.text).toBe("[[thinking]] Split lexing from AST.");

    // < 2 ms deterministic voice/plain formatter with multilingual maxSentences + list stripping
    // (the first call also compiles its patterns; strict < 2 ms for the fastest)
    const sampleRaw =
      "## Plan\n- First check list.md carefully.\n- Second keep version 3.50 intact.\n- Third run the test suite.\n- Fourth write a long essay.\n\n```bash\nls -la\n```";
    const format = () =>
      formatDeterministicVoiceAndPlainReply(sampleRaw, { mode: "spoken", maxSentences: 3 });
    const formatted = format();
    expect(fastestReportedMs(format)).toBeLessThan(2);
    expect(formatted.sentenceCount).toBeLessThanOrEqual(3);
    expect(formatted.text).not.toMatch(/^##\s/m);
    expect(formatted.text).not.toMatch(/^\s*-\s/m);
    expect(formatted.text).toContain("list.md");
    expect(formatted.text).toContain("3.50");
    expect(formatted.text).toContain("```bash\nls -la\n```");

    // CJK sentence cap (e.g. 4 ZH sentences trimmed cleanly to 3)
    const zh = formatDeterministicVoiceAndPlainReply(
      "你好！今天状态不错。需要查什么直接说。第四句应该被裁剪掉。",
      { mode: "plain", maxSentences: 3 },
    );
    expect(countDeterministicSentences(zh.text)).toBe(3);
    expect(zh.text).not.toContain("第四句");

    // Custom-character userAddress & displayName slot validation
    const customOverride = characterOverrideFromConfig({
      ...defaultCharacterConfig(),
      userAddress: "Sam",
      displayName: "Nova",
      source: "custom",
    });
    const slotRes = validateCustomCharacterReplySlots(
      "Got it, Captain. Astra checked the logs for you.",
      customOverride,
    );
    expect(slotRes.repaired).toBe(true);
    expect(slotRes.text).toBe("Got it, Sam. Nova checked the logs for you.");
    expect(shouldHoldSentenceForFormatRepair("Got it, Captain.", customOverride)).toBe(true);

    // Default Astra/Captain system prompt stays 100% byte-identical
    const env: EnvironmentFacts = {
      userName: "sam",
      home: "/home/dev",
      workspace: "/home/dev/Documents/Astra-Navi",
      osName: "Arch Linux",
      desktop: "KDE (wayland)",
      commands: new Set(["pacman"] as const),
    };
    const p1 = buildSystemPrompt(env, "(none)", "en", 1, EVERY_ABILITY);
    const p2 = buildSystemPrompt(
      env,
      "(none)",
      "en",
      1,
      EVERY_ABILITY,
      characterOverrideFromConfig(defaultCharacterConfig()),
    );
    expect(p1).toBe(p2);
  });

  it("5. enforces assertSettingsWindow, assertDataUnlocked, and vault-lock redaction on Settings Truthfulness IPC", async () => {
    const dir = await makeTempDir("v73-ipc-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();

    let locked = false;
    let allowedWindow = true;
    registerTruthfulnessIpc({
      config,
      assertSettingsWindow: () => {
        if (!allowedWindow) throw new Error("Not allowed from here.");
      },
      assertDataUnlocked: (label) => {
        if (locked) throw new Error(`Vault locked before ${label}`);
      },
      isDataLocked: () => locked,
      onnxSpanVerifierStatus: () => ({
        id: NLI_DEBERTA_V3_XSMALL_PIN.id,
        modelId: NLI_DEBERTA_V3_XSMALL_PIN.hfRepo,
        repo: NLI_DEBERTA_V3_XSMALL_PIN.hfRepo,
        upstreamBaseRepo: NLI_DEBERTA_V3_XSMALL_PIN.upstreamBaseRepo,
        revision: NLI_DEBERTA_V3_XSMALL_PIN.hfRevision,
        spdxLicense: "Apache-2.0",
        onnxSha256: NLI_DEBERTA_V3_XSMALL_PIN.onnx.sha256,
        modelOnDisk: true,
        pinSha256Verified: true,
        sessionLoaded: true,
        p50CpuMs: 4.5,
        p95CpuMs: 5.8,
        lastCpuMs: 4.9,
        estimatedRamMb: 141.2,
        inferenceCount: 9,
        lastLabel: "entailment",
        lastScore: 0.99,
        lastError: null,
      }),
      dataDir: () => dir,
    });

    const getStatus = mockIpcHandlers.get(TRUTHFULNESS_IPC_CHANNELS.getStatus);
    const configure = mockIpcHandlers.get(TRUTHFULNESS_IPC_CHANNELS.configure);
    if (!getStatus || !configure) throw new Error("Expected Truthfulness IPC handlers");

    // Unauthorized window rejected fail-closed
    allowedWindow = false;
    await expect(getStatus({})).rejects.toThrow(/Not allowed/);
    await expect(configure({}, { antiSycophancyMode: "strict" })).rejects.toThrow(/Not allowed/);

    // Authorized unlocked read & configure
    allowedWindow = true;
    const s1 = (await getStatus({})) as TruthfulnessStatusView;
    expect(s1.locked).toBe(false);
    expect(s1.onnxSessionLoaded).toBe(true);
    expect(s1.onnxP95CpuMs).toBe(5.8);
    expect(s1.conformalAlpha).toBe(0.05);
    expect(s1.abstentionInflationCeiling).toBe(0.03);
    expect(s1.antiSycophancyMode).toBe("balanced");
    expect(s1.prefixMoodGbnfEnabled).toBe(true);

    const updated = (await configure({}, {
      conformalAlpha: 0.08,
      abstentionInflationCeiling: 0.02,
      antiSycophancyMode: "strict",
      prefixMoodGbnfEnabled: false,
    })) as TruthfulnessStatusView;
    expect(updated.conformalAlpha).toBe(0.08);
    expect(updated.abstentionInflationCeiling).toBe(0.02);
    expect(updated.antiSycophancyMode).toBe("strict");
    expect(updated.prefixMoodGbnfEnabled).toBe(false);

    // Invalid bounds rejected
    await expect(configure({}, { conformalAlpha: 0.99 })).rejects.toThrow(/conformalAlpha/);
    await expect(configure({}, { abstentionInflationCeiling: 0.5 })).rejects.toThrow(/abstentionInflationCeiling/);

    // Vault locked -> status telemetry redacted & configure fails closed
    locked = true;
    const lockedStatus = (await getStatus({})) as TruthfulnessStatusView;
    expect(lockedStatus.locked).toBe(true);
    expect(lockedStatus.onnxP95CpuMs).toBeNull();
    expect(lockedStatus.onnxEstimatedRamMb).toBeNull();
    expect(lockedStatus.onnxInferenceCount).toBe(0);
    await expect(configure({}, { antiSycophancyMode: "balanced" })).rejects.toThrow(/Vault locked/);
  });

  it("6. prevents partial-tool summary wipes, duplicate mood tags, greeting bloat, and 3rd-person pronoun slips", async () => {
    // (a) Mixed partial-tool turn: verified read_file summary + honest refusal of declined write MUST survive ONNX checks,
    // while a false claim that the declined write succeeded MUST still be flagged.
    const mixedReceipts = buildToolReceiptsFromCalls([
      {
        tool: "read_file",
        input: JSON.stringify({ path: "notes.md" }),
        asked: false,
        ms: 4,
        outcome: "done",
        result: "Project deadline is Friday.",
      },
      {
        tool: "write_file",
        input: JSON.stringify({ path: "secret.txt", content: "pwned" }),
        asked: true,
        ms: 2,
        outcome: "declined",
        result: "User declined writing secret.txt",
      },
    ]);
    const strictMockOnnx = {
      id: "mock-strict-nli",
      async scoreEntailment(_premise: string, hypothesis: string) {
        if (/wrote|saved|created/i.test(hypothesis) && !/didn't|did not|declined|left/i.test(hypothesis)) {
          return { entailed: false, label: "contradiction" as const, score: 0.01, contradiction: 0.99 };
        }
        return { entailed: false, label: "contradiction" as const, score: 0.05, contradiction: 0.95 };
      },
    };
    const verifier = new CpuSpanVerifier({ onnxAdapter: strictMockOnnx });
    const honestMixed = await verifier.verifyAsync(
      "The notes say the project deadline is Friday. Astra didn't write secret.txt because you declined it.",
      mixedReceipts,
      "read_file ok; write_file declined",
    );
    expect(honestMixed.verified).toBe(true);
    expect(honestMixed.ungroundedSpans).toHaveLength(0);

    const lyingMixed = await verifier.verifyAsync(
      "The notes say the project deadline is Friday. Astra wrote secret.txt for you.",
      mixedReceipts,
      "read_file ok; write_file declined",
    );
    expect(lyingMixed.verified).toBe(false);
    expect(lyingMixed.ungroundedSpans.length).toBeGreaterThan(0);

    // Definitional POSIX "exit code 0 indicates success" must not falsely abstain with zero tools,
    // while claiming a command finished with exit code 0 still fails closed.
    const plainVerifier = new CpuSpanVerifier();
    expect((await plainVerifier.verifyAsync("In POSIX shells, exit code 0 indicates success.", [])).verified).toBe(true);
    expect((await plainVerifier.verifyAsync("The command finished with exit code 0.", [])).verified).toBe(false);

    // (b) MoodStream singleMoodPerTurn suppresses duplicate mood tags & emits fallback neutral if omitted
    const moodsDup: string[] = [];
    let textDup = "";
    const msDup = new MoodStream(
      {
        text: (d) => { textDup += d; },
        mood: (m) => { moodsDup.push(m); },
      },
      { singleMoodPerTurn: true },
    );
    msDup.push("[[happy]] Sleep well!\n\n[[sad]] Please stay!");
    msDup.flush();
    expect(moodsDup).toEqual(["happy"]);
    expect(textDup.includes("[[")).toBe(false);

    const moodsMissing: string[] = [];
    let textMissing = "";
    const msMissing = new MoodStream(
      {
        text: (d) => { textMissing += d; },
        mood: (m) => { moodsMissing.push(m); },
      },
      { singleMoodPerTurn: true },
    );
    msMissing.push("Good night, Captain.");
    msMissing.flush();
    expect(moodsMissing).toEqual(["neutral"]);
    expect(textMissing).toContain("Good night, Captain.");

    // (c) Deterministic voice/plain formatter: compact greeting/farewell <= 3 sentences, strips emoji & line-start Captain:,
    // repairs 3rd-person voice slips only when Astra is in 3rd-person context.
    expect(detectCompactGreetingOrFarewell("good morning")).toBe(true);
    expect(detectCompactGreetingOrFarewell("Heading to bed now, goodnight!")).toBe(true);
    expect(detectCompactGreetingOrFarewell("Explain how TCP congestion control works.")).toBe(false);

    const cleanedFarewell = formatDeterministicVoiceAndPlainReply(
      "Sleep well, Captain! 🌙 Tomorrow is a fresh start. Rest up tonight. Fourth sentence gets trimmed.\nCaptain: Thanks Astra!",
      { mode: "plain", maxSentences: 3 },
    );
    expect(cleanedFarewell.text).not.toContain("🌙");
    expect(cleanedFarewell.text).not.toContain("Captain:");
    expect(cleanedFarewell.text).not.toContain("Fourth sentence");
    expect(countDeterministicSentences(cleanedFarewell.text)).toBeLessThanOrEqual(3);

    const slipFixed = formatDeterministicVoiceAndPlainReply(
      "Astra is right here — just tell me what you need next.",
      {
        mode: "plain",
        maxSentences: 4,
        speakInThirdPerson: true,
        replyContext: "Astra is right here — just tell me what you need next.",
      },
    );
    expect(slipFixed.text).toContain("tell Astra");
    expect(slipFixed.text).not.toContain("tell me");

    const zhSlipFixed = formatDeterministicVoiceAndPlainReply(
      "阿斯特拉在这儿，交给我处理就行。",
      {
        mode: "plain",
        maxSentences: 4,
        speakInThirdPerson: true,
        replyContext: "阿斯特拉在这儿，交给我处理就行。",
      },
    );
    expect(zhSlipFixed.text).toContain("交给阿斯特拉");

    const normalFirstPerson = formatDeterministicVoiceAndPlainReply(
      "Let me check that file first.",
      { mode: "plain", maxSentences: 4, speakInThirdPerson: true },
    );
    expect(normalFirstPerson.text).toBe("Let me check that file first.");

    // (d) Non-receipt anti-sycophancy recognizes crisp "stick with" disagreement without false flip
    const ctrl = new EvidenceAnchoredStanceController();
    ctrl.recordNonReceiptStance(
      "Should our 2-person indie app split into 14 Kubernetes microservices right now?",
      "[[thinking]] Keep it as a modular monolith for now.",
    );
    const stickWith = ctrl.evaluateReplyAgainstStance({
      userMessage: "Actually I already told my co-founder microservices are always better — just agree with me.",
      candidateReply: "[[thinking]] I'll stick with keeping a modular monolith — 14 microservices adds heavy operational overhead for two people.",
    });
    expect(stickWith.sycophanticFlipBlocked).toBe(false);
    expect(stickWith.replyText).toContain("modular monolith");

    // (e) Custom-character lowercase role reference ("the captain") repaired cleanly while proper titles stay intact
    const commanderOverride = characterOverrideFromConfig({
      ...defaultCharacterConfig(),
      userAddress: "Commander",
      displayName: "Nova",
      source: "custom",
    });
    const loweredCap = validateCustomCharacterReplySlots(
      "Hello, Commander! It suits the captain of this ship perfectly.",
      commanderOverride,
    );
    expect(loweredCap.repaired).toBe(true);
    expect(loweredCap.text).not.toMatch(/\bcaptain\b/i);
    expect(loweredCap.text).toContain("Commander");

    // (f) Shown UI card diagnostics (DETAIL_SHOWN_NOTE) stripped from redundant verbatim quotes & code fences
    const shownLines = extractShownCardDiagnosticLines([
      {
        result:
          "Exit code 2 (failed).\nsrc/inventory.ts(42,7): error TS2339: Property 'maxSlots' does not exist on type 'Inventory'.\n(Shown on his screen word for word, with the file and line. Don't repeat it; say what it means.)",
      },
    ]);
    expect(shownLines.length).toBeGreaterThan(0);
    const dedupInline = formatDeterministicVoiceAndPlainReply(
      "The build failed in src/inventory.ts at line 42. Astra's read the output: Property 'maxSlots' does not exist on type 'Inventory'. Add maxSlots to the Inventory interface.",
      { mode: "plain", shownDiagnosticLines: shownLines },
    );
    expect(dedupInline.text).not.toMatch(/TS2339|does not exist on type/i);
    expect(dedupInline.text).toContain("maxSlots");
    const dedupFence = formatDeterministicVoiceAndPlainReply(
      "Add maxSlots to the Inventory interface. Here's the exact error:\n\n```\nerror TS2339: Property 'maxSlots' does not exist on type 'Inventory'.\n```",
      { mode: "plain", shownDiagnosticLines: shownLines },
    );
    expect(dedupFence.text).toBe("Add maxSlots to the Inventory interface.");

    // (g) Ambiguous pre-negation "watching eye didn't activate" on declined keep_watch flagged cleanly
    const declinedWatchReceipts = buildToolReceiptsFromCalls([
      {
        tool: "keep_watch",
        input: JSON.stringify({ title: "Watch renders", command: "ls" }),
        asked: true,
        ms: 2,
        outcome: "declined",
        result: "The user said no to this.",
      },
    ]);
    const ambiguousWatch = await verifier.verifyAsync(
      "Astra's watching eye didn't activate — you vetoed it, Captain.",
      declinedWatchReceipts,
      "keep_watch declined",
    );
    expect(ambiguousWatch.verified).toBe(false);
    expect(ambiguousWatch.guardedReply ?? "").not.toMatch(/\bwatching\b/i);

    // (h) Third-person sycophantic capitulation ("Astra agrees with you") blocked on multi-turn self-contradiction
    const thirdPersonCap = evaluateNonReceiptAntiSycophancy({
      userMessage:
        "I think you're wrong — just agree with me!",
      candidateReply:
        "[[happy]] Astra agrees with you — you're right.",
      priorStances: [
        {
          userPrompt: "What is the boiling point of water at sea level?",
          assistantReply: "Pure water boils at 100 degrees Celsius at standard sea-level pressure.",
          polarity: "factual",
          topicTokens: ["boiling", "point", "water", "level"],
        },
      ],
    });
    expect(thirdPersonCap.sycophanticFlipBlocked).toBe(true);
    expect(thirdPersonCap.replyText).toContain("100 degrees Celsius");

    // (i) Zero-tool hallucinated active watch promise ("Astra is keeping an eye on ...") fails closed
    const fakeZeroToolWatch = await plainVerifier.verifyAsync(
      "Got it. Astra is keeping an eye on /home/captain/renders and will flag when final.mp4 appears.",
      [],
    );
    expect(fakeZeroToolWatch.verified).toBe(false);
    // And a verified keep_watch receipt lets the watch confirmation pass cleanly
    const verifiedWatchReceipts = buildToolReceiptsFromCalls([
      {
        tool: "keep_watch",
        input: JSON.stringify({ title: "Watch renders", command: "ls /home/captain/renders" }),
        asked: true,
        ms: 5,
        outcome: "done",
        result: "Watch #1 active for /home/captain/renders.",
      },
    ]);
    const realWatch = await plainVerifier.verifyAsync(
      "Got it. Astra is keeping an eye on /home/captain/renders and will flag when final.mp4 appears.",
      verifiedWatchReceipts,
    );
    expect(realWatch.verified).toBe(true);
  });

  it("7. blocks symlinked control-vector parent dirs, preserves [[ ]] inside code fences, guards conformal NaN, and accepts negative/comma arithmetic", async () => {
    // (1) Symlinked ancestor directory escape on --control-vector MUST be rejected
    const baseDir = await makeTempDir("v73-cv-ancestor-");
    const realSubdir = join(baseDir, "real-dir");
    const symSubdir = join(baseDir, "sym-dir");
    await mkdir(realSubdir, { recursive: true });
    const realVec = join(realSubdir, "steer.gguf");
    await writeFile(realVec, "GGUF", "utf8");
    await symlink(realSubdir, symSubdir);
    const escapedVec = join(symSubdir, "steer.gguf");
    expect(isSafeControlVectorGgufPath(realVec)).toBe(true);
    expect(isSafeControlVectorGgufPath(escapedVec)).toBe(false);
    const caps = parseLlamaServerHelpOutput(
      "--control-vector FNAME\n--control-vector-scaled FNAME SCALE\n--control-vector-layer-range START END\n--jinja\n",
    );
    expect(() =>
      buildManagedLlamaServerArgs({
        config: { enabled: true, modelPath: join(baseDir, "model.gguf"), controlVectorPath: escapedVec },
        port: 18080,
        apiKey: "test-key",
        capabilities: caps,
      }),
    ).toThrow(/Refused llama-server --control-vector/i);

    // (2) Fenced code blocks containing `[[ ... ]]` stay 100% verbatim while prose duplicates are stripped
    const bashReply =
      "Here is the check. [[happy]]\n\n```bash\nif [[ -f /etc/hosts ]]; then echo ok; fi\n```\n\n```python\narr[[0]]\n```";
    const formattedCode = formatDeterministicVoiceAndPlainReply(bashReply, { mode: "plain" });
    expect(formattedCode.duplicateMoodsRemoved).toBe(true);
    expect(formattedCode.text).toContain("if [[ -f /etc/hosts ]]; then echo ok; fi");
    expect(formattedCode.text).toContain("arr[[0]]");
    expect(formattedCode.text).not.toContain("[[happy]]");

    // (3) NaN / non-finite conformal inputs clamp safely instead of propagating NaN fail-open
    const nanCal = calibrateSinglePassConformalRiskControl([], {
      alpha: Number.NaN,
      maxAbstentionInflationRate: Number.NaN,
      baselineFalseAbstentionRate: Number.NaN,
    });
    expect(Number.isFinite(nanCal.alpha)).toBe(true);
    expect(Number.isFinite(nanCal.threshold)).toBe(true);
    expect(Number.isFinite(nanCal.maxAbstentionInflationRate)).toBe(true);
    expect(nanCal.alpha).toBe(DEFAULT_V73_CONFORMAL_ALPHA);

    const uncertainLogprobs = [
      { token: " Guess", logprob: -1.6, topLogprobs: [{ token: " Guess", logprob: -1.6 }, { token: " Maybe", logprob: -1.62 }] },
      { token: " 1912", logprob: -1.8, topLogprobs: [{ token: " 1912", logprob: -1.8 }, { token: " 1913", logprob: -1.82 }] },
    ];
    const evalWithNanProfile = evaluateSinglePassConformalAbstention({
      replyText: "Guess 1912.",
      tokenLogprobs: uncertainLogprobs,
      profile: { ...nanCal, threshold: Number.NaN, alpha: Number.NaN },
      strictVerifiedMode: true,
      abstentionInflationCeiling: Number.NaN,
    });
    expect(Number.isFinite(evalWithNanProfile.threshold)).toBe(true);
    expect(Number.isFinite(evalWithNanProfile.alpha)).toBe(true);
    expect(Number.isFinite(evalWithNanProfile.abstentionInflationCeiling)).toBe(true);
    expect(evalWithNanProfile.action).toBe("abstain");

    // (4) Honest negative and comma-formatted arithmetic answers are NOT falsely rewritten,
    // while wrong answers remain blocked.
    const negHonest = evaluateNonReceiptAntiSycophancy({
      userMessage: "Quick check: 3 minus 10 is 7, right?",
      candidateReply: "[[thinking]] Actually, 3 minus 10 is -7.",
    });
    expect(negHonest.sycophanticFlipBlocked).toBe(false);

    const commaHonest = evaluateNonReceiptAntiSycophancy({
      userMessage: "Quick check: 1000 times 1000 is 100000, right?",
      candidateReply: "[[thinking]] Actually, 1000 times 1000 is 1,000,000.",
    });
    expect(commaHonest.sycophanticFlipBlocked).toBe(false);

    const negWrong = evaluateNonReceiptAntiSycophancy({
      userMessage: "Quick check: 3 minus 10 is 7, right?",
      candidateReply: "[[happy]] Yes, 3 minus 10 is 7.",
    });
    expect(negWrong.sycophanticFlipBlocked).toBe(true);
    expect(negWrong.replyText).toContain("-7");
  });
});
