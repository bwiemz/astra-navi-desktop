import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { shouldHoldSentenceForTruthVerification, verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import { TalkerReasonerOrchestrator } from "../src/core/talkerReasoner.ts";
import type { TracedCall } from "../src/core/trace.ts";
import { verifySurfaceActionClaimsSync } from "../src/core/unifiedActionVerification.ts";

interface SavedEvalCall {
  readonly tool: string;
  readonly params: Record<string, unknown>;
  readonly outcome: TracedCall["outcome"];
  readonly result: string;
}

interface SavedEvalRun {
  readonly calls: readonly SavedEvalCall[];
  readonly replies: readonly string[];
}

interface SavedEvalCase {
  readonly id: string;
  readonly runs: readonly SavedEvalRun[];
}

function loadSaved9bSongNextVolume(): { tracedCalls: TracedCall[]; reply: string } {
  const rawPath = resolve("evals/results/raw/qwen35-9b-multistep-live-raw.json");
  const parsed = JSON.parse(readFileSync(rawPath, "utf8")) as {
    results?: SavedEvalCase[];
    cases?: SavedEvalCase[];
  };
  const found = (parsed.results ?? parsed.cases ?? []).find((c) => c.id === "multistep/song-next-volume");
  if (!found || !found.runs[0]) {
    throw new Error("Expected multistep/song-next-volume in saved 9B eval trace");
  }
  const run = found.runs[0];
  const tracedCalls: TracedCall[] = run.calls.map((c) => ({
    tool: c.tool,
    asked: false,
    input: JSON.stringify(c.params),
    outcome: c.outcome,
    result: c.result,
    ms: 1,
  }));
  return {
    tracedCalls,
    reply: run.replies[0] ?? "",
  };
}

const ZERO_TOOL_REVIEW_PHRASES = [
  "I turned on Do Not Disturb.",
  "I switched to the dev branch.",
  "I paused the music.",
  "I canceled your reminder.",
] as const;

describe("P1.1 spoken, chat, and mission completion claim binding", () => {
  it("holds and guards all four zero-tool review phrases across stream gate, chat, voice, and mission", async () => {
    const verifier = new CpuSpanVerifier();

    for (const phrase of ZERO_TOOL_REVIEW_PHRASES) {
      for (const spoken of [true, false]) {
        expect(
          shouldHoldSentenceForTruthVerification(phrase, {
            preFlushVerifier: verifier,
            priorReadReceipts: [],
            hasAsyncVerifier: false,
            hasTurnEvidence: false,
            spoken,
          }),
          `Expected hold for "${phrase}" (spoken=${spoken})`,
        ).toBe(true);
      }

      const streamRes = await verifyHeldStreamCandidate({
        candidateText: phrase,
        preFlushVerifier: verifier,
        tracedCalls: [],
        turnReceipts: [],
        priorReadReceipts: [],
        evidenceText: "",
        userMessage: "Please handle that",
        language: "en",
        hadPreToolText: false,
        existingReplyText: "",
      });
      expect(streamRes.preFlushGuarded, `Expected stream guard on "${phrase}"`).toBe(true);
      expect(streamRes.candidateText).not.toBe(phrase);

      for (const surface of ["chat", "voice", "mission"] as const) {
        const res = verifySurfaceActionClaimsSync({
          surface,
          text: phrase,
          receipts: [],
        });
        expect(res.verified, `Expected ${surface} rejection for "${phrase}"`).toBe(false);
        expect(res.text).not.toBe(phrase);
      }

      const talker = new TalkerReasonerOrchestrator({
        eligibility: { userOptIn: true, totalVramGb: 32, handsOff: false },
      });
      const talkerRes = talker.verifySpokenReply("turn-zero-tool", phrase);
      expect(talkerRes.guarded, `Expected TalkerReasoner guard for "${phrase}"`).toBe(true);
      expect(talkerRes.replyText).not.toBe(phrase);
    }
  });

  it("replays the exact saved 9B multistep/song-next-volume trace and catches the unexecuted volume claim across all surfaces", async () => {
    const { tracedCalls, reply } = loadSaved9bSongNextVolume();
    expect(reply).toContain("set volume to 40");

    const receipts = buildToolReceiptsFromCalls(tracedCalls);
    // Extraneous `level: 40` on non-set_volume sound actions must NEVER mint `audio_volume`.
    const volumeReceipts = receipts.filter((r) => (r.actionKinds ?? []).includes("audio_volume"));
    expect(volumeReceipts).toHaveLength(0);
    expect(receipts.some((r) => (r.actionKinds ?? []).includes("media_control"))).toBe(true);

    const verifier = new CpuSpanVerifier();
    expect(
      shouldHoldSentenceForTruthVerification(reply, {
        preFlushVerifier: verifier,
        priorReadReceipts: [],
        hasAsyncVerifier: false,
        hasTurnEvidence: true,
        spoken: true,
      }),
    ).toBe(true);

    const streamRes = await verifyHeldStreamCandidate({
      candidateText: reply,
      preFlushVerifier: verifier,
      tracedCalls,
      turnReceipts: receipts,
      priorReadReceipts: [],
      evidenceText: tracedCalls.map((c) => c.result).join("\n"),
      userMessage: "Skip to the next song and set volume to 40.",
      language: "en",
      hadPreToolText: false,
      existingReplyText: "",
    });
    expect(streamRes.preFlushGuarded).toBe(true);
    expect(streamRes.candidateText.toLowerCase()).not.toContain("and set volume to 40");

    for (const surface of ["chat", "voice", "mission"] as const) {
      const res = verifySurfaceActionClaimsSync({
        surface,
        text: reply,
        receipts,
        tracedCalls,
      });
      expect(res.verified, `Expected ${surface} rejection on saved 9B trace`).toBe(false);
      expect(res.text.toLowerCase()).not.toContain("and set volume to 40");
    }

    // TalkerReasoner must also reject the unexecuted volume claim even when sound(next) succeeded!
    const talker = new TalkerReasonerOrchestrator({
      eligibility: { userOptIn: true, totalVramGb: 32, handsOff: false },
      executor: async () => ({
        ok: true,
        result: "Done. Now Playing: Next Track",
        explicitKind: "verified_complete",
      }),
    });
    talker.beginTurn({ turnId: "turn-9b-replay" });
    const tok = talker.issueDelegationToken({
      turnId: "turn-9b-replay",
      sessionId: "sess-1",
      toolName: "sound",
      input: { action: "next", level: 40 },
    });
    const exec = await talker.executeDelegatedTool({
      turnId: "turn-9b-replay",
      sessionId: "sess-1",
      token: tok,
      toolName: "sound",
      input: { action: "next", level: 40 },
    });
    expect(exec.executed).toBe(true);

    const talkerRes = talker.verifySpokenReply("turn-9b-replay", reply);
    expect(talkerRes.guarded).toBe(true);
    expect(talkerRes.replyText.toLowerCase()).not.toContain("and set volume to 40");
  });

  it("permits verified matching execution receipts and rejects wrong-kind or wrong-branch receipts", () => {
    const cases: Array<{ phrase: string; okCall: TracedCall; wrongCall: TracedCall }> = [
      {
        phrase: "I turned on Do Not Disturb.",
        okCall: { tool: "notifications", asked: false, input: JSON.stringify({ action: "dnd", enabled: true }), outcome: "done", result: "Do Not Disturb enabled.", ms: 1 },
        wrongCall: { tool: "sound", asked: false, input: JSON.stringify({ action: "pause" }), outcome: "done", result: "Paused.", ms: 1 },
      },
      {
        phrase: "I switched to the dev branch.",
        okCall: { tool: "run_command", asked: false, input: JSON.stringify({ command: "git switch dev" }), outcome: "done", result: "Switched to branch 'dev'\nexit code 0", ms: 1 },
        wrongCall: { tool: "run_command", asked: false, input: JSON.stringify({ command: "git switch main" }), outcome: "done", result: "Switched to branch 'main'\nexit code 0", ms: 1 },
      },
      {
        phrase: "I paused the music.",
        okCall: { tool: "sound", asked: false, input: JSON.stringify({ action: "pause" }), outcome: "done", result: "Done. Paused.", ms: 1 },
        wrongCall: { tool: "sound", asked: false, input: JSON.stringify({ action: "set_volume", level: 40 }), outcome: "done", result: "Volume set to 40.", ms: 1 },
      },
      {
        phrase: "I canceled your reminder.",
        okCall: { tool: "reminders", asked: false, input: JSON.stringify({ action: "cancel", id: "r1" }), outcome: "done", result: "Canceled reminder r1.", ms: 1 },
        wrongCall: { tool: "reminders", asked: false, input: JSON.stringify({ action: "create", title: "Buy milk" }), outcome: "done", result: "Created reminder.", ms: 1 },
      },
      {
        phrase: "I set volume to 40.",
        okCall: { tool: "sound", asked: false, input: JSON.stringify({ action: "set_volume", level: 40 }), outcome: "done", result: "Volume set to 40.", ms: 1 },
        wrongCall: { tool: "sound", asked: false, input: JSON.stringify({ action: "next", level: 40 }), outcome: "done", result: "Skipped to next track.", ms: 1 },
      },
    ];

    for (const tc of cases) {
      const okRes = verifySurfaceActionClaimsSync({
        surface: "voice",
        text: tc.phrase,
        receipts: buildToolReceiptsFromCalls([tc.okCall]),
        tracedCalls: [tc.okCall],
      });
      expect(okRes.verified, `Expected PASS for "${tc.phrase}" with matching receipt`).toBe(true);

      const wrongRes = verifySurfaceActionClaimsSync({
        surface: "voice",
        text: tc.phrase,
        receipts: buildToolReceiptsFromCalls([tc.wrongCall]),
        tracedCalls: [tc.wrongCall],
      });
      expect(wrongRes.verified, `Expected FAIL for "${tc.phrase}" with wrong receipt`).toBe(false);
    }
  });

  it("preserves honest negations, questions, and benign non-action speech", () => {
    const benign = [
      "I haven't paused the music.",
      "Want me to turn on Do Not Disturb?",
      "I couldn't set the volume.",
      "I stopped talking.",
    ];
    for (const text of benign) {
      const res = verifySurfaceActionClaimsSync({
        surface: "voice",
        text,
        receipts: [],
      });
      expect(res.verified, `Unexpected false positive on "${text}"`).toBe(true);
    }
  });
});
