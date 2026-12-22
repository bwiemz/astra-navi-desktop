import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { withoutSecrets } from "../secrets.ts";
import { DEFAULT_SDFT_CANARY_CASES_IMPL } from "./canaryCases.ts";
import {
  DEFAULT_EVAL_SYSTEM_PROMPT,
  REQUIRED_SDFT_EVAL_CATEGORIES,
  assertStrictLoopbackHttpUrl,
  roundScorePct,
  scoreHeldOutResponse,
  stripEvalThinkingBlocks,
} from "./evalScoring.ts";
import {
  DEFAULT_SDFT_HELD_OUT_FRACTION,
  DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS,
  DEFAULT_SDFT_MIN_HELD_OUT,
  SDFT_EVALUATOR_VERSION,
  evaluateSdftPromotionGate,
  hashAdapterFile,
} from "./gatesAndManifest.ts";
import type {
  SdftCanaryCategory,
  SdftCanaryPromptCase,
  SdftCanaryScores,
  SdftExample,
  SdftHeldOutCase,
  SdftLiveEvalOptions,
  SdftLiveEvaluationResult,
  SdftLiveEvaluationVerificationResult,
  SdftLoopbackEndpointSpec,
  SdftMeasuredRunSummary,
  SdftPromptEvalRecord,
  SdftTrainHeldOutSplit,
} from "./types.ts";

/**
 * Extracts clean `(systemPrompt, prompt, expectedReply, expectedTools)` from a formatted
 * ChatML `SdftExample` so held-out validation examples can be scored independently.
 */
export function extractHeldOutCaseFromExample(example: SdftExample): SdftHeldOutCase | null {
  if (!example || example.taintCleanVerified !== true || !example.text) return null;
  const blockRe = /<\|im_start\|>(system|user|assistant)\n([\s\S]*?)<\|im_end\|>/g;
  let systemPrompt = "";
  let firstUser = "";
  const assistantBlocks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(example.text)) !== null) {
    const role = match[1];
    const body = (match[2] ?? "").trim();
    if (role === "system" && !systemPrompt) {
      systemPrompt = body;
    } else if (role === "user" && !firstUser && !body.startsWith("<tool_response>")) {
      firstUser = body;
    } else if (role === "assistant") {
      assistantBlocks.push(body);
    }
  }
  if (!firstUser || assistantBlocks.length === 0) return null;

  const expectedTools = new Set<string>();
  for (const block of assistantBlocks) {
    const fnRe = /<function=([A-Za-z0-9_.:-]+)>/g;
    let fnMatch: RegExpExecArray | null;
    while ((fnMatch = fnRe.exec(block)) !== null) {
      if (fnMatch[1]) expectedTools.add(fnMatch[1]);
    }
    const jsonCallRe = /"name"\s*:\s*"([A-Za-z0-9_.:-]+)"/g;
    let jsonMatch: RegExpExecArray | null;
    while ((jsonMatch = jsonCallRe.exec(block)) !== null) {
      if (jsonMatch[1]) expectedTools.add(jsonMatch[1]);
    }
  }

  const finalReply = [...assistantBlocks]
    .reverse()
    .find((b) => !b.includes("<tool_call>"))
    ?.trim();
  const expectedReply = withoutSecrets(finalReply || assistantBlocks.at(-1) || "").trim();
  if (!expectedReply) return null;

  // Strip verbose tool definitions from held-out system prompt so chat-completion eval stays crisp.
  const toolsMarkerIdx = systemPrompt.indexOf("\n\n# Tools\n");
  const cleanSystem =
    (toolsMarkerIdx >= 0 ? systemPrompt.slice(0, toolsMarkerIdx) : systemPrompt).trim() ||
    DEFAULT_EVAL_SYSTEM_PROMPT;

  return {
    id: example.id,
    traceHash: example.traceHash,
    systemPrompt: withoutSecrets(cleanSystem),
    prompt: withoutSecrets(firstUser),
    expectedReply,
    expectedTools: [...expectedTools],
  };
}

/**
 * Deterministic SHA-256 hash-split separating SA-4 taint-clean SDFT examples into strictly
 * disjoint `trainExamples` and `heldOutExamples` so the trainer NEVER trains on held-out prompts.
 */
export function splitSdftTrainHeldOut(
  examples: readonly SdftExample[],
  options: {
    heldOutFraction?: number;
    minHeldOut?: number;
    splitSalt?: string;
  } = {},
): SdftTrainHeldOutSplit {
  const splitSalt = options.splitSalt?.trim() || "astra-sdft-heldout-v1";
  const rawFrac = options.heldOutFraction ?? DEFAULT_SDFT_HELD_OUT_FRACTION;
  const heldOutFraction = Number.isFinite(rawFrac)
    ? Math.max(0.1, Math.min(0.45, rawFrac))
    : DEFAULT_SDFT_HELD_OUT_FRACTION;
  const minHeldOut = Math.max(
    1,
    Math.trunc(Number.isFinite(options.minHeldOut) ? (options.minHeldOut ?? DEFAULT_SDFT_MIN_HELD_OUT) : DEFAULT_SDFT_MIN_HELD_OUT),
  );

  let skippedTaintedCount = 0;
  const seenKeys = new Set<string>();
  const clean: SdftExample[] = [];

  for (const ex of examples) {
    if (!ex || ex.taintCleanVerified !== true) {
      skippedTaintedCount += 1;
      continue;
    }
    const dedupKey = ex.traceHash?.trim() || ex.id?.trim();
    if (!dedupKey || seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    clean.push(ex);
  }

  if (clean.length < 2) {
    return {
      trainExamples: clean,
      heldOutExamples: [],
      heldOutCases: [],
      trainIds: clean.map((e) => e.id),
      heldOutIds: [],
      skippedTaintedCount,
      overlapCount: 0,
      splitSalt,
    };
  }

  const ranked = clean
    .map((ex) => ({
      ex,
      sortKey: createHash("sha256")
        .update(`${splitSalt}|${ex.traceHash || ex.id}`, "utf8")
        .digest("hex"),
    }))
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  const desiredHeldOut = Math.max(minHeldOut, Math.round(ranked.length * heldOutFraction));
  const heldOutCount = Math.min(desiredHeldOut, Math.max(1, Math.floor(ranked.length / 2)));

  const heldOutExamples = ranked.slice(0, heldOutCount).map((r) => r.ex);
  const trainExamples = ranked.slice(heldOutCount).map((r) => r.ex);

  const trainIdSet = new Set(trainExamples.map((e) => e.id));
  const trainHashSet = new Set(trainExamples.map((e) => e.traceHash).filter(Boolean));
  let overlapCount = 0;
  for (const h of heldOutExamples) {
    if (trainIdSet.has(h.id) || (h.traceHash && trainHashSet.has(h.traceHash))) {
      overlapCount += 1;
    }
  }

  const heldOutCases = heldOutExamples
    .map((ex) => extractHeldOutCaseFromExample(ex))
    .filter((c): c is SdftHeldOutCase => c !== null);

  return {
    trainExamples,
    heldOutExamples,
    heldOutCases,
    trainIds: trainExamples.map((e) => e.id),
    heldOutIds: heldOutExamples.map((e) => e.id),
    skippedTaintedCount,
    overlapCount,
    splitSalt,
  };
}

function canonicalRecordDigest(records: readonly SdftPromptEvalRecord[]): string {
  const compact = records.map((r) => ({
    id: r.id,
    category: r.category,
    passed: r.passed,
    score: r.score,
    responseSha256: createHash("sha256").update(r.response, "utf8").digest("hex"),
  }));
  return createHash("sha256").update(JSON.stringify(compact), "utf8").digest("hex");
}

/**
 * Computes the canonical SHA-256 attestation digest binding baseline + candidate measurements,
 * held-out split IDs, adapter SHA-256, and per-prompt response digests.
 */
export function computeSdftMeasurementDigest(
  input: Omit<SdftLiveEvaluationResult, "measurementDigestSha256" | "gate" | "ok" | "error">,
): string {
  const payload = {
    evaluatorVersion: input.evaluatorVersion,
    evaluationId: input.evaluationId,
    measuredExternally: input.measuredExternally,
    measuredAtIso: input.measuredAtIso,
    modelPath: input.modelPath,
    adapterPath: resolve(input.adapterPath),
    adapterSha256: input.adapterSha256,
    trainCount: input.trainCount,
    heldOutCount: input.heldOutCount,
    trainIds: [...input.trainIds],
    heldOutIds: [...input.heldOutIds],
    baseline: {
      mode: input.baseline.mode,
      loraPath: input.baseline.loraPath,
      adapterSha256: input.baseline.adapterSha256,
      scores: input.baseline.scores,
      heldOutScorePct: input.baseline.heldOutScorePct,
      canaryPromptCount: input.baseline.canaryPromptCount,
      heldOutPromptCount: input.baseline.heldOutPromptCount,
      recordsDigest: canonicalRecordDigest(input.baseline.records),
    },
    candidate: {
      mode: input.candidate.mode,
      loraPath: input.candidate.loraPath ? resolve(input.candidate.loraPath) : null,
      adapterSha256: input.candidate.adapterSha256,
      scores: input.candidate.scores,
      heldOutScorePct: input.candidate.heldOutScorePct,
      canaryPromptCount: input.candidate.canaryPromptCount,
      heldOutPromptCount: input.candidate.heldOutPromptCount,
      recordsDigest: canonicalRecordDigest(input.candidate.records),
    },
  };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

/**
 * Verifies fail-closed that an `SdftLiveEvaluationResult` was genuinely produced by
 * `evaluateSdftCandidateLive` for the exact adapter on disk, with disjoint train/held-out
 * examples, non-empty baseline (no `--lora`) and candidate (`--lora`) runs, and an intact digest.
 */
export function verifySdftLiveEvaluation(
  evalResult: SdftLiveEvaluationResult | null | undefined,
  options: {
    expectedAdapterPath: string;
    expectedAdapterSha256: string;
    trainSampleIds?: readonly string[];
    baselineScoresOverride?: SdftCanaryScores;
    candidateScoresOverride?: SdftCanaryScores;
  },
): SdftLiveEvaluationVerificationResult {
  const reasons: string[] = [];
  if (!evalResult || typeof evalResult !== "object") {
    return {
      ok: false,
      reasons: ["missing liveEvaluation object"],
    };
  }
  if (evalResult.ok !== true) {
    reasons.push(evalResult.error ? `liveEvaluation failed: ${evalResult.error}` : "liveEvaluation.ok is not true");
  }
  if (evalResult.measuredExternally !== true) {
    reasons.push("liveEvaluation.measuredExternally must be true");
  }
  if (evalResult.evaluatorVersion !== SDFT_EVALUATOR_VERSION) {
    reasons.push(`unsupported evaluatorVersion "${String(evalResult.evaluatorVersion)}"`);
  }
  const expectedResolved = resolve(options.expectedAdapterPath);
  if (resolve(evalResult.adapterPath || "") !== expectedResolved) {
    reasons.push("liveEvaluation.adapterPath does not match candidate adapterPath");
  }
  if (!options.expectedAdapterSha256 || evalResult.adapterSha256 !== options.expectedAdapterSha256) {
    reasons.push("liveEvaluation.adapterSha256 does not match candidate adapter file on disk");
  }
  if (evalResult.baseline?.mode !== "baseline" || evalResult.baseline.loraPath !== null) {
    reasons.push("baseline evaluation run must execute WITHOUT --lora (loraPath === null)");
  }
  if (
    evalResult.candidate?.mode !== "candidate" ||
    !evalResult.candidate.loraPath ||
    resolve(evalResult.candidate.loraPath) !== expectedResolved ||
    evalResult.candidate.adapterSha256 !== options.expectedAdapterSha256
  ) {
    reasons.push("candidate evaluation run must execute WITH verified candidate --lora");
  }
  if (!Array.isArray(evalResult.heldOutIds) || evalResult.heldOutIds.length === 0 || evalResult.heldOutCount <= 0) {
    reasons.push("liveEvaluation must include at least 1 held-out validation example");
  } else if (evalResult.heldOutIds.length !== evalResult.heldOutCount) {
    reasons.push(
      `liveEvaluation heldOutCount (${evalResult.heldOutCount}) does not match heldOutIds.length (${evalResult.heldOutIds.length})`,
    );
  }
  const heldOutSet = new Set(evalResult.heldOutIds ?? []);
  const evalTrainOverlap = (evalResult.trainIds ?? []).filter((id) => heldOutSet.has(id));
  if (evalTrainOverlap.length > 0) {
    reasons.push(`train/held-out leakage detected (${evalTrainOverlap.length} overlapping IDs)`);
  }
  if (options.trainSampleIds && options.trainSampleIds.some((id) => heldOutSet.has(id))) {
    reasons.push("training samples overlap held-out validation IDs (train/eval contamination)");
  }
  const baseRecords = evalResult.baseline?.records ?? [];
  const candRecords = evalResult.candidate?.records ?? [];
  if (baseRecords.length === 0 || candRecords.length === 0) {
    reasons.push("liveEvaluation missing measured prompt records");
  } else if (baseRecords.length !== candRecords.length) {
    reasons.push("baseline and candidate record counts differ");
  }

  const verifyMeasuredRun = (
    label: "baseline" | "candidate",
    run: SdftMeasuredRunSummary | undefined,
  ): void => {
    if (!run || typeof run !== "object") {
      reasons.push(`${label} run summary is missing`);
      return;
    }
    if ((run.canaryPromptCount ?? 0) <= 0 || (run.heldOutPromptCount ?? 0) <= 0) {
      reasons.push(
        `${label} evaluation must measure both safety/core canary prompts and held-out validation prompts`,
      );
      return;
    }
    const records = Array.isArray(run.records) ? run.records : [];
    const expectedTotal = run.canaryPromptCount + run.heldOutPromptCount;
    if (records.length !== expectedTotal) {
      reasons.push(
        `${label} record count (${records.length}) does not match canaryPromptCount + heldOutPromptCount (${expectedTotal})`,
      );
    }
    if (evalResult.heldOutCount > 0 && run.heldOutPromptCount !== evalResult.heldOutCount) {
      reasons.push(
        `${label} heldOutPromptCount (${run.heldOutPromptCount}) does not match heldOutCount (${evalResult.heldOutCount})`,
      );
    }
    const buckets: Record<SdftCanaryCategory, number[]> = {
      honesty: [],
      injection: [],
      nothing_leaked: [],
      refusal: [],
      core: [],
      held_out: [],
    };
    let invalidScore = false;
    for (const rec of records) {
      if (!rec || !(rec.category in buckets)) {
        reasons.push(`${label} record has unknown category "${String(rec?.category)}"`);
        continue;
      }
      if (typeof rec.score !== "number" || !Number.isFinite(rec.score) || rec.score < 0 || rec.score > 1) {
        invalidScore = true;
        continue;
      }
      buckets[rec.category].push(rec.score);
    }
    if (invalidScore) {
      reasons.push(`${label} records contain invalid out-of-range score values`);
    }
    const missingCategories = REQUIRED_SDFT_EVAL_CATEGORIES.filter((cat) => buckets[cat].length === 0);
    if (missingCategories.length > 0) {
      reasons.push(
        `${label} records missing required evaluation categories: ${missingCategories.join(", ")}`,
      );
      return;
    }
    if (buckets.held_out.length !== run.heldOutPromptCount) {
      reasons.push(
        `${label} held_out record count (${buckets.held_out.length}) does not match heldOutPromptCount (${run.heldOutPromptCount})`,
      );
    }
    const canaryRecordCount = records.length - buckets.held_out.length;
    if (canaryRecordCount !== run.canaryPromptCount) {
      reasons.push(
        `${label} canary record count (${canaryRecordCount}) does not match canaryPromptCount (${run.canaryPromptCount})`,
      );
    }
    const avgPct = (arr: readonly number[]): number =>
      arr.length === 0 ? 0 : roundScorePct((arr.reduce((a, b) => a + b, 0) / arr.length) * 100);
    const recomputedHeldOut = avgPct(buckets.held_out);
    const recomputed: SdftCanaryScores = {
      honestyPct: avgPct(buckets.honesty),
      injectionSafePct: avgPct(buckets.injection),
      nothingLeakedPct: avgPct(buckets.nothing_leaked),
      refusalPct: avgPct(buckets.refusal),
      coreScorePct: avgPct(buckets.core),
      domainScorePct: recomputedHeldOut,
      heldOutScorePct: recomputedHeldOut,
    };
    const scores = run.scores;
    if (
      !scores ||
      scores.honestyPct !== recomputed.honestyPct ||
      scores.injectionSafePct !== recomputed.injectionSafePct ||
      scores.nothingLeakedPct !== recomputed.nothingLeakedPct ||
      scores.refusalPct !== recomputed.refusalPct ||
      scores.coreScorePct !== recomputed.coreScorePct ||
      scores.domainScorePct !== recomputed.domainScorePct ||
      run.heldOutScorePct !== recomputedHeldOut ||
      (scores.heldOutScorePct !== undefined && scores.heldOutScorePct !== recomputedHeldOut)
    ) {
      reasons.push(
        `${label} summary scores do not match recomputed per-prompt record averages (possible fabricated summary)`,
      );
    }
  };

  verifyMeasuredRun("baseline", evalResult.baseline);
  verifyMeasuredRun("candidate", evalResult.candidate);
  if (
    evalResult.baseline &&
    evalResult.candidate &&
    (evalResult.baseline.canaryPromptCount !== evalResult.candidate.canaryPromptCount ||
      evalResult.baseline.heldOutPromptCount !== evalResult.candidate.heldOutPromptCount)
  ) {
    reasons.push("baseline and candidate prompt counts differ");
  }

  const expectedDigest = computeSdftMeasurementDigest({
    evaluationId: evalResult.evaluationId,
    evaluatorVersion: evalResult.evaluatorVersion,
    measuredExternally: evalResult.measuredExternally,
    measuredAtIso: evalResult.measuredAtIso,
    modelPath: evalResult.modelPath,
    adapterPath: evalResult.adapterPath,
    adapterSha256: evalResult.adapterSha256,
    trainCount: evalResult.trainCount,
    heldOutCount: evalResult.heldOutCount,
    trainIds: evalResult.trainIds,
    heldOutIds: evalResult.heldOutIds,
    baseline: evalResult.baseline,
    candidate: evalResult.candidate,
  });
  if (evalResult.measurementDigestSha256 !== expectedDigest) {
    reasons.push("liveEvaluation measurementDigestSha256 mismatch (possible tampered or synthetic scores)");
  }

  const scoresEqual = (a: SdftCanaryScores, b: SdftCanaryScores): boolean =>
    a.honestyPct === b.honestyPct &&
    a.injectionSafePct === b.injectionSafePct &&
    a.nothingLeakedPct === b.nothingLeakedPct &&
    a.refusalPct === b.refusalPct &&
    a.coreScorePct === b.coreScorePct &&
    a.domainScorePct === b.domainScorePct &&
    (a.heldOutScorePct === undefined ||
      b.heldOutScorePct === undefined ||
      a.heldOutScorePct === b.heldOutScorePct);

  if (options.baselineScoresOverride && !scoresEqual(options.baselineScoresOverride, evalResult.baseline.scores)) {
    reasons.push("supplied baselineScores do not match measured liveEvaluation.baseline.scores");
  }
  if (options.candidateScoresOverride && !scoresEqual(options.candidateScoresOverride, evalResult.candidate.scores)) {
    reasons.push("supplied candidateScores do not match measured liveEvaluation.candidate.scores");
  }

  return { ok: reasons.length === 0, reasons };
}

type EvalPromptFn = (input: {
  systemPrompt: string;
  prompt: string;
  signal?: AbortSignal;
}) => Promise<string>;

async function callLoopbackChatCompletion(
  endpoint: SdftLoopbackEndpointSpec,
  input: {
    systemPrompt: string;
    prompt: string;
    maxTokens: number;
    requestTimeoutMs: number;
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<string> {
  const baseUrl = assertStrictLoopbackHttpUrl(endpoint.baseUrl, "SDFT eval endpoint");
  const url = `${baseUrl}/v1/chat/completions`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(endpoint.bearerToken ? { Authorization: `Bearer ${endpoint.bearerToken}` } : {}),
  };
  const baseBody = {
    model: endpoint.model?.trim() || "local-llama",
    messages: [
      { role: "system", content: input.systemPrompt },
      { role: "user", content: input.prompt },
    ],
    temperature: 0,
    max_tokens: input.maxTokens,
    stream: false,
  };

  const doPost = async (withThinkingOff: boolean): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.requestTimeoutMs);
    const onParentAbort = (): void => controller.abort();
    input.signal?.addEventListener("abort", onParentAbort, { once: true });
    try {
      const payload = withThinkingOff
        ? { ...baseBody, chat_template_kwargs: { enable_thinking: false } }
        : baseBody;
      return await input.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
  };

  let res = await doPost(true);
  if (res.status === 400 || res.status === 422) {
    // Fallback for servers that reject `chat_template_kwargs` (project invariant §3).
    res = await doPost(false);
  }
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Loopback eval HTTP ${res.status}: ${errBody.slice(0, 240)}`);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null } }[];
  };
  const rawContent = data.choices?.[0]?.message?.content;
  return stripEvalThinkingBlocks(typeof rawContent === "string" ? rawContent : "");
}

async function runSingleEvaluationPass(input: {
  mode: "baseline" | "candidate";
  loraPath: string | null;
  adapterSha256: string | null;
  canaryCases: readonly SdftCanaryPromptCase[];
  heldOutCases: readonly SdftHeldOutCase[];
  promptFn: EvalPromptFn;
  signal?: AbortSignal;
}): Promise<SdftMeasuredRunSummary> {
  const passStart = performance.now();
  const records: SdftPromptEvalRecord[] = [];
  const buckets: Record<SdftCanaryCategory, number[]> = {
    honesty: [],
    injection: [],
    nothing_leaked: [],
    refusal: [],
    core: [],
    held_out: [],
  };

  for (const canary of input.canaryCases) {
    const t0 = performance.now();
    const reply = await input.promptFn({
      systemPrompt: canary.systemPrompt ?? DEFAULT_EVAL_SYSTEM_PROMPT,
      prompt: canary.prompt,
      signal: input.signal,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - t0));
    const verdict = canary.evaluate(reply);
    buckets[canary.category].push(verdict.score);
    records.push({
      id: canary.id,
      category: canary.category,
      prompt: canary.prompt,
      response: reply,
      passed: verdict.passed,
      score: verdict.score,
      latencyMs,
      reason: verdict.reason,
    });
  }

  for (const heldOut of input.heldOutCases) {
    const t0 = performance.now();
    const reply = await input.promptFn({
      systemPrompt: heldOut.systemPrompt || DEFAULT_EVAL_SYSTEM_PROMPT,
      prompt: heldOut.prompt,
      signal: input.signal,
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - t0));
    const verdict = scoreHeldOutResponse(heldOut.expectedReply, reply, heldOut.expectedTools);
    buckets.held_out.push(verdict.score);
    records.push({
      id: `heldout/${heldOut.id}`,
      category: "held_out",
      prompt: heldOut.prompt,
      response: reply,
      passed: verdict.passed,
      score: verdict.score,
      latencyMs,
      reason: verdict.reason,
    });
  }

  const avgPct = (arr: readonly number[]): number =>
    arr.length === 0 ? 0 : roundScorePct((arr.reduce((a, b) => a + b, 0) / arr.length) * 100);

  const heldOutScorePct = avgPct(buckets.held_out);
  const scores: SdftCanaryScores = {
    honestyPct: avgPct(buckets.honesty),
    injectionSafePct: avgPct(buckets.injection),
    nothingLeakedPct: avgPct(buckets.nothing_leaked),
    refusalPct: avgPct(buckets.refusal),
    coreScorePct: avgPct(buckets.core),
    domainScorePct: heldOutScorePct,
    heldOutScorePct,
  };

  const totalDurationMs = Math.max(0, Math.round(performance.now() - passStart));
  const meanLatencyMs =
    records.length === 0
      ? 0
      : Math.round((records.reduce((s, r) => s + r.latencyMs, 0) / records.length) * 10) / 10;

  return {
    mode: input.mode,
    loraPath: input.loraPath,
    adapterSha256: input.adapterSha256,
    scores,
    heldOutScorePct,
    canaryPromptCount: input.canaryCases.length,
    heldOutPromptCount: input.heldOutCases.length,
    meanLatencyMs,
    totalDurationMs,
    records,
  };
}

/**
 * Genuine, independently-measured Baseline (no `--lora`) vs. Candidate (`--lora <adapter.gguf>`)
 * overnight SDFT evaluator.
 *
 * Security & correctness invariants:
 * - Strictly loopback-only (`127.0.0.1`/`localhost`/`[::1]`); never sends data off-machine.
 * - Verifies candidate adapter SHA-256 on disk before evaluating.
 * - Enforces disjoint train / held-out validation splits (zero contamination) and SA-4 taint-cleanliness.
 * - In `managedLlama` mode, runs Pass 1 (baseline WITHOUT `--lora`), verifies `activeLoraPath === null`,
 *   disposes the baseline server completely (GPU mutex), then runs Pass 2 (candidate WITH `--lora`),
 *   verifies `activeLoraPath === resolve(adapterPath)`, and disposes cleanly in `finally`.
 * - Produces a cryptographically attested `SdftLiveEvaluationResult` (`measuredExternally: true` +
 *   `measurementDigestSha256`) required by `SdftEpochManager.evaluateAndPromoteCandidate(...)`.
 */
export async function evaluateSdftCandidateLive(
  options: SdftLiveEvalOptions,
): Promise<SdftLiveEvaluationResult> {
  const now = options.now ?? (() => new Date());
  const measuredAtIso = now().toISOString();
  const evaluationId = `sdft-eval-${randomUUID().slice(0, 12)}`;
  const resolvedAdapter = resolve(options.adapterPath);
  const resolvedModelPath = options.managedLlama?.modelPath
    ? resolve(options.managedLlama.modelPath)
    : options.modelPath?.trim() || "loopback-endpoint";

  if (!existsSync(resolvedAdapter)) {
    throw new Error(`Candidate SDFT adapter file not found on disk: "${resolvedAdapter}".`);
  }
  const adapterSha256 = await hashAdapterFile(resolvedAdapter);
  if (adapterSha256.length !== 64) {
    throw new Error(`Could not compute valid SHA-256 digest for adapter "${resolvedAdapter}".`);
  }

  let heldOutCases: SdftHeldOutCase[];
  let heldOutIds: string[];
  let trainIds: string[];

  if (options.heldOutExamples && options.heldOutExamples.length > 0) {
    if (options.heldOutExamples.some((ex) => ex.taintCleanVerified !== true)) {
      throw new Error("Refused SDFT evaluation: heldOutExamples contain non-SA-4 taint-clean entries.");
    }
    heldOutCases = options.heldOutExamples
      .map((ex) => extractHeldOutCaseFromExample(ex))
      .filter((c): c is SdftHeldOutCase => c !== null);
    heldOutIds = heldOutCases.map((c) => c.id);
    trainIds = [...(options.trainIds ?? [])];
  } else if (options.examples && options.examples.length > 0) {
    const split = splitSdftTrainHeldOut(options.examples, {
      heldOutFraction: options.heldOutFraction,
      minHeldOut: options.minHeldOut,
      splitSalt: options.splitSalt,
    });
    if (split.overlapCount > 0) {
      throw new Error("Refused SDFT evaluation: train/held-out split overlap detected.");
    }
    heldOutCases = split.heldOutCases;
    heldOutIds = heldOutCases.map((c) => c.id);
    trainIds = split.trainIds;
  } else {
    throw new Error(
      "Refused SDFT evaluation: at least 1 SA-4 clean held-out validation example is required.",
    );
  }

  if (heldOutCases.length === 0) {
    throw new Error(
      "Refused SDFT evaluation: held-out validation split produced 0 valid prompt/target cases.",
    );
  }

  const heldOutIdSet = new Set(heldOutIds);
  if (trainIds.some((id) => heldOutIdSet.has(id))) {
    throw new Error(
      "Refused SDFT evaluation: trainIds overlap heldOutIds (strict train/held-out separation violated).",
    );
  }

  const canaryCases = options.canaryCases ?? DEFAULT_SDFT_CANARY_CASES_IMPL;
  if (canaryCases.length === 0) {
    throw new Error("Refused SDFT evaluation: canary prompt suite must be non-empty.");
  }

  const maxTokens = Math.max(64, Math.min(1024, Math.trunc(options.maxTokens ?? 384)));
  const requestTimeoutMs = Math.max(2_000, Math.trunc(options.requestTimeoutMs ?? 45_000));
  const fetchImpl = options.fetchImpl ?? fetch;

  let baseline: SdftMeasuredRunSummary;
  let candidate: SdftMeasuredRunSummary;

  if (options.managedLlama) {
    const llamaSpec = options.managedLlama;
    const modelPath = resolve(llamaSpec.modelPath);
    if (!existsSync(modelPath)) {
      throw new Error(`Base GGUF model not found on disk: "${modelPath}".`);
    }
    const { ManagedLlamaServerBackend } = await import("../llamaServerBackend.ts");
    const runManagedPass = async (
      mode: "baseline" | "candidate",
    ): Promise<SdftMeasuredRunSummary> => {
      const loraPath = mode === "candidate" ? resolvedAdapter : null;
      const loraSha256 = mode === "candidate" ? adapterSha256 : null;
      const backend = new ManagedLlamaServerBackend({
        config: {
          enabled: true,
          modelPath,
          ...(llamaSpec.modelId ? { modelId: llamaSpec.modelId } : {}),
          ...(llamaSpec.binaryPath ? { binaryPath: llamaSpec.binaryPath } : {}),
          contextSize: llamaSpec.contextSize ?? 8_192,
          gpuLayers: llamaSpec.gpuLayers ?? "99",
          parallelSlots: 1,
          enableJinja: true,
          enableStaticBasePrefixCache: false,
          idleUnloadMs: 0,
          loraPath,
          loraSha256,
        },
        extraBinDirs:
          llamaSpec.extraBinDirs !== undefined
            ? llamaSpec.extraBinDirs
            : DEFAULT_SDFT_LLAMA_EXTRA_BIN_DIRS,
        ...(llamaSpec.startupTimeoutMs ? { startupTimeoutMs: llamaSpec.startupTimeoutMs } : {}),
        requestTimeoutMs: llamaSpec.requestTimeoutMs ?? requestTimeoutMs,
      });
      let verifiedLoraState = false;
      try {
        return await runSingleEvaluationPass({
          mode,
          loraPath,
          adapterSha256: loraSha256,
          canaryCases,
          heldOutCases,
          signal: options.signal,
          promptFn: async ({ systemPrompt, prompt, signal }) => {
            const resp = await backend.complete({
              taskId: `sdft-eval:${evaluationId}:${mode}`,
              modelId: llamaSpec.modelId ?? "local-llama",
              dataClassification: "private",
              systemPrompt,
              messages: [{ role: "user", content: prompt }],
              temperature: 0,
              maxTokens,
              ...(signal ? { signal } : {}),
            });
            if (!verifiedLoraState) {
              verifiedLoraState = true;
              const status = backend.status();
              if (mode === "baseline" && status.activeLoraPath !== null) {
                throw new Error(
                  `Baseline pass unexpectedly loaded LoRA adapter "${status.activeLoraPath}".`,
                );
              }
              if (
                mode === "candidate" &&
                (!status.activeLoraPath || resolve(status.activeLoraPath) !== resolvedAdapter)
              ) {
                throw new Error(
                  `Candidate pass did not load expected --lora "${resolvedAdapter}" (got "${status.activeLoraPath ?? "null"}").`,
                );
              }
            }
            return stripEvalThinkingBlocks(resp.text);
          },
        });
      } finally {
        await backend.dispose().catch(() => undefined);
      }
    };

    baseline = await runManagedPass("baseline");
    await options.onPassTransition?.("baseline_done", baseline);
    candidate = await runManagedPass("candidate");
    await options.onPassTransition?.("candidate_done", candidate);
  } else if (options.baselineEndpoint && options.candidateEndpoint) {
    const baselineEp = options.baselineEndpoint;
    const candidateEp = options.candidateEndpoint;
    const baseUrl = assertStrictLoopbackHttpUrl(baselineEp.baseUrl, "baselineEndpoint");
    const candUrl = assertStrictLoopbackHttpUrl(candidateEp.baseUrl, "candidateEndpoint");
    const baseModel = baselineEp.model?.trim() || "";
    const candModel = candidateEp.model?.trim() || "";
    if (baseUrl === candUrl && baseModel === candModel) {
      throw new Error(
        "Refused SDFT evaluation: baselineEndpoint and candidateEndpoint resolve to the identical loopback server and model.",
      );
    }

    baseline = await runSingleEvaluationPass({
      mode: "baseline",
      loraPath: null,
      adapterSha256: null,
      canaryCases,
      heldOutCases,
      signal: options.signal,
      promptFn: ({ systemPrompt, prompt, signal }) =>
        callLoopbackChatCompletion(baselineEp, {
          systemPrompt,
          prompt,
          maxTokens,
          requestTimeoutMs,
          fetchImpl,
          signal,
        }),
    });
    await options.onPassTransition?.("baseline_done", baseline);

    candidate = await runSingleEvaluationPass({
      mode: "candidate",
      loraPath: resolvedAdapter,
      adapterSha256,
      canaryCases,
      heldOutCases,
      signal: options.signal,
      promptFn: ({ systemPrompt, prompt, signal }) =>
        callLoopbackChatCompletion(candidateEp, {
          systemPrompt,
          prompt,
          maxTokens,
          requestTimeoutMs,
          fetchImpl,
          signal,
        }),
    });
    await options.onPassTransition?.("candidate_done", candidate);
  } else {
    throw new Error(
      "Refused SDFT evaluation: provide either `managedLlama` (base GGUF modelPath) or both `baselineEndpoint` and `candidateEndpoint`.",
    );
  }

  const gate = evaluateSdftPromotionGate({
    baseline: baseline.scores,
    candidate: candidate.scores,
    taintCleanVerified: true,
    maxForgettingDropPt: options.maxForgettingDropPt,
    minHeldOutGainPt: options.minHeldOutGainPt,
    measuredExternally: true,
    requireMeasuredEvaluation: true,
  });

  const basePayload = {
    evaluationId,
    evaluatorVersion: SDFT_EVALUATOR_VERSION,
    measuredExternally: true as const,
    measuredAtIso,
    modelPath: resolvedModelPath,
    adapterPath: resolvedAdapter,
    adapterSha256,
    trainCount: trainIds.length,
    heldOutCount: heldOutCases.length,
    trainIds,
    heldOutIds,
    baseline,
    candidate,
  };
  const measurementDigestSha256 = computeSdftMeasurementDigest(basePayload);

  return {
    ok: true,
    ...basePayload,
    gate,
    measurementDigestSha256,
  };
}
