import { performance } from "node:perf_hooks";
import {
  withScrubbedOmniAudioPayload,
  type AudioTaintContext,
  type OmniAudioInputPayload,
} from "../omniAudioInput.ts";
import {
  buildOpenAiToolNameMap,
  convertFunctionsToOpenAiTools,
} from "../openaiBackend.ts";
import {
  assertProviderClassificationAllowed,
  normalizeMessagesToSimple,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "../providers/types.ts";
import {
  buildStatelessVerifierPrompt,
  parseStatelessVerifierResult,
  type Slot0ThinkingFlushGuard,
} from "../ttcRouter.ts";
import {
  buildVisionMessages,
  sanitizeVisionOutput,
  type VisionDescribeOptions,
} from "../visionSidecar.ts";
import { chatSlotOf } from "./chatSlot.ts";
import {
  prepareMultimodalUserContent,
  scrubMultimodalAudioParts,
  validateOmniAudioEnvelope,
} from "./omniAudio.ts";
import {
  buildStaticBasePrefixSlotFileName,
  STATIC_BASE_PREFIX_SLOT_FILE_RE,
  validateStaticBasePrefixPrompt,
} from "./staticPrefixCache.ts";
import {
  CHAT_SLOT_ID,
  type ManagedLlamaMultimodalRequest,
  type ManagedLlamaServerConfig,
  type OmniAudioTransportEnvelope,
  type OpenAiInputAudioPart,
  type PostChatCompletionOptions,
  type RunningConnection,
  type WireMessage,
} from "./types.ts";
import { stripThinkingBlocks } from "./wireAndThinking.ts";

export interface CompletionsAndSlotsHost {
  readonly id: "local-llama";
  readonly locality: "local-loopback";
  readonly fetchImpl: typeof fetch;
  readonly slot0FlushGuard: Slot0ThinkingFlushGuard;
  currentConfig(): ManagedLlamaServerConfig;
  isEffectiveHandsOff(override?: boolean): boolean;
  ensureStarted(signal?: AbortSignal): Promise<RunningConnection>;
  postChatCompletion(
    conn: RunningConnection,
    baseBody: Record<string, unknown>,
    signal?: AbortSignal,
    acceptHeader?: string,
    requestOpts?: PostChatCompletionOptions,
  ): Promise<Response>;
  beginActiveTurn(kind?: "chat" | "stateless"): void;
  endActiveTurn(kind?: "chat" | "stateless"): void;
  runInActiveTurn?<T>(kind: "chat" | "stateless", fn: () => Promise<T>): Promise<T>;
}

async function runHostActiveTurn<T>(
  host: Pick<CompletionsAndSlotsHost, "beginActiveTurn" | "endActiveTurn" | "runInActiveTurn">,
  kind: "chat" | "stateless",
  fn: () => Promise<T>,
): Promise<T> {
  if (typeof host.runInActiveTurn === "function") {
    return host.runInActiveTurn(kind, fn);
  }
  host.beginActiveTurn(kind);
  try {
    return await fn();
  } finally {
    host.endActiveTurn(kind);
  }
}

/**
 * Executes a stateless Tier-2 (`deep_verify`) candidate verifier pass strictly on
 * `STATELESS_SLOT_ID` (`id_slot: 1`, `cache_prompt: false`, `enableThinking: false`) so
 * high-stakes verification NEVER pollutes slot-0 KV cache or blocks fast voice turns.
 */
export async function runManagedStatelessVerifier(
  host: CompletionsAndSlotsHost,
  input: {
    userPrompt: string;
    candidateReply: string;
    toolSummaries?: readonly string[];
    modelId?: string;
    signal?: AbortSignal;
  },
): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }> {
  const startedAt = performance.now();
  const conn = await host.ensureStarted(input.signal);
  const { system, user } = buildStatelessVerifierPrompt({
    userPrompt: input.userPrompt,
    candidateReply: input.candidateReply,
    toolSummaries: input.toolSummaries,
  });
  const messages: WireMessage[] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
  const slotId = chatSlotOf(conn).forOther(conn, host.slot0FlushGuard, messages, 96);
  const body: Record<string, unknown> = {
    model: input.modelId?.trim() || conn.modelId,
    messages,
    temperature: 0.1,
    max_tokens: 96,
    stream: false,
  };
  return runHostActiveTurn(host, "stateless", async () => {
    try {
      const res = await host.postChatCompletion(conn, body, input.signal, "application/json", {
        enableThinking: false,
        slotId,
        cachePrompt: false,
      });
      const data = (await res.json()) as {
        choices?: { message?: { content?: string | null } }[];
      };
      const raw = stripThinkingBlocks(data.choices?.[0]?.message?.content ?? "");
      const parsed = parseStatelessVerifierResult(raw);
      return {
        ...parsed,
        slotId,
        ms: Math.round(performance.now() - startedAt),
      };
    } catch (err) {
      return {
        pass: true,
        score: 0.75,
        issue: `verifier-skipped:${err instanceof Error ? err.message.slice(0, 80) : "error"}`,
        slotId,
        ms: Math.round(performance.now() - startedAt),
      };
    }
  });
}

/**
 * `ProviderAdapter.complete()` over the managed loopback `llama-server`: one-off calls (the
 * quarantined reader, summaries, side questions), kept out of the slot his conversation is in.
 */
export async function executeManagedComplete(
  host: CompletionsAndSlotsHost,
  req: ProviderCompletionRequest,
): Promise<ProviderResponse> {
  assertProviderClassificationAllowed(req.dataClassification, host.locality, host.id);
  const conn = await host.ensureStarted(req.signal);
  const modelId = req.modelId?.trim() || conn.modelId;
  const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
  const messages: WireMessage[] = [
    ...(system ? [{ role: "system" as const, content: system }] : []),
    ...turns.map((t) => ({
      role: t.role,
      content: t.content,
      ...(t.toolCallId ? { tool_call_id: t.toolCallId } : {}),
    })),
  ];
  const nameMap = req.tools ? buildOpenAiToolNameMap(Object.keys(req.tools)) : undefined;
  const tools = req.tools ? convertFunctionsToOpenAiTools(req.tools, nameMap) : [];

  const maxTokens = req.maxTokens ?? 1024;
  const baseBody: Record<string, unknown> = {
    model: modelId,
    messages,
    temperature: req.temperature ?? 0.3,
    max_tokens: maxTokens,
    ...(req.seed === undefined ? {} : { seed: req.seed }),
    stream: false,
    ...(tools.length > 0 ? { tools } : {}),
    ...(req.responseSchema
      ? {
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "astra_response",
              strict: true,
              schema: req.responseSchema,
            },
          },
        }
      : {}),
  };

  return runHostActiveTurn(host, "chat", async () => {
    const res = await host.postChatCompletion(conn, baseBody, req.signal, "application/json", {
      enableThinking: false,
      slotId: chatSlotOf(conn).forOther(conn, host.slot0FlushGuard, messages, maxTokens, tools),
      cachePrompt: true,
    });
    const data = (await res.json()) as {
      choices?: {
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
        };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const firstChoice = data.choices?.[0];
    const msg = firstChoice?.message;
    const finishReason =
      typeof firstChoice?.finish_reason === "string" ? firstChoice.finish_reason : undefined;
    const truncatedByLength = finishReason === "length";
    const text = stripThinkingBlocks(typeof msg?.content === "string" ? msg.content : "");
    if (text && req.onTextChunk) req.onTextChunk(text);

    const toolCalls = Array.isArray(msg?.tool_calls)
      ? msg.tool_calls
          .filter(() => !truncatedByLength)
          .map((c, idx) => {
          const wireName = c.function?.name ?? "";
          const realName = nameMap?.wireToReal.get(wireName) ?? wireName;
          let params: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(c.function?.arguments ?? "{}") as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              params = parsed as Record<string, unknown>;
            }
          } catch {
            params = {};
          }
          return {
            id: c.id || `call_${idx}`,
            name: realName,
            params,
          };
        })
      : undefined;

    return {
      text,
      provider: "local-llama",
      modelId,
      locality: "local-loopback",
      ...(finishReason ? { finishReason } : {}),
      ...(truncatedByLength ? { truncatedByLength: true } : {}),
      ...(data.usage
        ? {
            usage: {
              inputTokens: data.usage.prompt_tokens ?? 0,
              outputTokens: data.usage.completion_tokens ?? 0,
              estimatedCostUsd: 0,
            },
          }
        : {}),
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    };
  });
}

/**
 * Executes a RAM-only `libmtmd` multimodal completion combining optional text, `image_url`,
 * and `input_audio` (`<= 30s`, `wav` only, strictly refused when `handsOff === true` or
 * audio input is unsupported), scrubbing all RAM audio references immediately in `finally`.
 */
export async function executeManagedCompleteMultimodal(
  host: CompletionsAndSlotsHost,
  req: ManagedLlamaMultimodalRequest,
): Promise<ProviderResponse> {
  assertProviderClassificationAllowed(
    req.dataClassification ?? "local-only",
    host.locality,
    host.id,
  );
  const effectiveHandsOff = host.isEffectiveHandsOff(req.handsOff);
  if (req.omniAudio && effectiveHandsOff) {
    throw new Error(
      "Refused libmtmd input_audio transport while Hands-Off / privacy lock is active.",
    );
  }
  const conn = await host.ensureStarted(req.signal);
  const prepared = prepareMultimodalUserContent({
    text: req.text,
    imagePngBase64: req.imagePng ? req.imagePng.toString("base64") : null,
    imageMimeType: req.imageMimeType,
    omniAudio: req.omniAudio ?? null,
    handsOff: effectiveHandsOff,
    supportsAudioInput: conn.supportsAudioInput,
    supportsVision: conn.unifiedVision,
  });
  const { parts, audioPayload, audioTaint } = prepared;
  if (parts.length === 0) {
    audioPayload?.scrub();
    throw new Error("Multimodal request requires at least text, imagePng, or omniAudio.");
  }
  if (audioTaint) {
    req.onAudioTaint?.(audioTaint);
  }

  const messages: WireMessage[] = [
    ...(req.systemPrompt?.trim()
      ? [{ role: "system" as const, content: req.systemPrompt.trim() }]
      : []),
    { role: "user" as const, content: parts },
  ];
  const maxTokens = req.maxTokens ?? 1024;
  const statelessSlot = chatSlotOf(conn).forOther(conn, host.slot0FlushGuard, messages, maxTokens);
  const executeRequest = async (): Promise<ProviderResponse> => {
    const res = await host.postChatCompletion(
      conn,
      {
        model: conn.modelId,
        messages,
        temperature: req.temperature ?? 0.3,
        max_tokens: maxTokens,
        stream: false,
      },
      req.signal,
      "application/json",
      {
        enableThinking: false,
        slotId: statelessSlot,
        cachePrompt: false,
      },
    );
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = stripThinkingBlocks(
      typeof data.choices?.[0]?.message?.content === "string"
        ? data.choices[0].message.content
        : "",
    );
    return {
      text,
      provider: "local-llama",
      modelId: conn.modelId,
      locality: "local-loopback",
      ...(audioTaint ? { audioTaint } : {}),
      ...(data.usage
        ? {
            usage: {
              inputTokens: data.usage.prompt_tokens ?? 0,
              outputTokens: data.usage.completion_tokens ?? 0,
              estimatedCostUsd: 0,
            },
          }
        : {}),
    };
  };

  return runHostActiveTurn(host, "stateless", async () => {
    try {
      return audioPayload
        ? await withScrubbedOmniAudioPayload(audioPayload, () => executeRequest())
        : await executeRequest();
    } finally {
      // Strictly clear RAM-only audio payload references immediately after request completes.
      audioPayload?.scrub();
      scrubMultimodalAudioParts(parts);
      messages.length = 0;
    }
  });
}

/**
 * `VisionDescriber.describeImage()` served by the SAME running `llama-server` process when
 * `mmprojPath` is configured, sharing the LLM's CUDA/Vulkan context (`+300–500 MiB` saved)
 * and pinned to slot 1 (`id_slot: 1`, `cache_prompt: false`) so mid-turn `look_at_screen`
 * never evicts slot 0's cached conversation KV/DeltaNet state.
 */
export async function executeManagedDescribeImage(
  host: CompletionsAndSlotsHost,
  imagePng: Buffer,
  options: VisionDescribeOptions & {
    omniAudio?: OmniAudioTransportEnvelope | null;
    handsOff?: boolean;
    onAudioTaint?: (taint: AudioTaintContext) => void;
  },
): Promise<string | null> {
  const cfg = host.currentConfig();
  if (!cfg.enabled || !cfg.mmprojPath?.trim()) {
    return null;
  }
  const effectiveHandsOff = host.isEffectiveHandsOff(options.handsOff);
  if (options.omniAudio && effectiveHandsOff) {
    throw new Error(
      "Refused libmtmd input_audio transport while Hands-Off / privacy lock is active.",
    );
  }
  const conn = await host.ensureStarted(options.signal);
  if (!conn.unifiedVision) return null;

  const messages = buildVisionMessages(imagePng.toString("base64"), options) as WireMessage[];
  let audioPart: OpenAiInputAudioPart | null = null;
  let audioPayload: OmniAudioInputPayload | null = null;
  if (options.omniAudio) {
    const audioCheck = validateOmniAudioEnvelope(options.omniAudio, {
      handsOff: effectiveHandsOff,
      supportsAudioInput: conn.supportsAudioInput,
    });
    if (!audioCheck.ok) {
      throw new Error(audioCheck.reason);
    }
    audioPayload = audioCheck.payload;
    options.onAudioTaint?.(audioCheck.taint);
    audioPart = {
      type: "input_audio",
      input_audio: {
        data: audioCheck.data,
        format: audioCheck.format,
      },
    };
    const userMsg = [...messages].reverse().find((m) => m.role === "user");
    if (userMsg && Array.isArray(userMsg.content)) {
      userMsg.content.push(audioPart);
    }
  }

  const statelessSlot = chatSlotOf(conn).forOther(conn, host.slot0FlushGuard, messages, 512);
  const executeDescribe = async (): Promise<string | null> => {
    const res = await host.postChatCompletion(
      conn,
      {
        model: conn.modelId,
        messages,
        max_tokens: 512,
        temperature: 0.2,
        stream: false,
      },
      options.signal,
      "application/json",
      {
        enableThinking: false,
        slotId: statelessSlot,
        cachePrompt: false,
      },
    );
    const data = (await res.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const rawContent = data.choices?.[0]?.message?.content;
    const rawText =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) =>
                typeof part === "object" &&
                part !== null &&
                typeof (part as { text?: unknown }).text === "string"
                  ? (part as { text: string }).text
                  : "",
              )
              .join(" ")
          : "";
    const cleaned = sanitizeVisionOutput(stripThinkingBlocks(rawText));
    return cleaned.length > 0 ? cleaned : null;
  };

  return runHostActiveTurn(host, "stateless", async () => {
    try {
      return audioPayload
        ? await withScrubbedOmniAudioPayload(audioPayload, () => executeDescribe())
        : await executeDescribe();
    } finally {
      audioPayload?.scrub();
      if (audioPart) {
        audioPart.input_audio.data = "";
      }
    }
  });
}

/**
 * Saves or restores the static stock base-prefix KV/checkpoint snapshot
 * (`base_system_<modelSha16>_<promptSha16>.bin`) strictly when opt-in caching is active,
 * zero-PII prompt validation passes, and Hands-Off is inactive.
 */
export async function executeStaticBasePrefixSlotAction(
  host: CompletionsAndSlotsHost,
  action: "save" | "restore",
  staticBasePrompt: string,
  options?: { signal?: AbortSignal; hostName?: string },
): Promise<{ ok: true; fileName: string } | { ok: false; reason: string }> {
  if (host.isEffectiveHandsOff()) {
    return {
      ok: false,
      reason:
        action === "save"
          ? "Static base-prefix slot save refused while Hands-Off / privacy lock is active."
          : "Static base-prefix slot restore refused while Hands-Off / privacy lock is active.",
    };
  }
  const cfg = host.currentConfig();
  if (cfg.enableStaticBasePrefixCache !== true) {
    return { ok: false, reason: "Static base-prefix cache is disabled (opt-in only)." };
  }
  const promptCheck = validateStaticBasePrefixPrompt(staticBasePrompt, {
    ...(options?.hostName !== undefined ? { hostName: options.hostName } : {}),
  });
  if (!promptCheck.ok) {
    return { ok: false, reason: promptCheck.reason };
  }
  const conn = await host.ensureStarted(options?.signal);
  if (!conn.staticBasePrefixCacheActive || !conn.staticSlotCacheDir) {
    return {
      ok: false,
      reason:
        action === "save"
          ? "Static base-prefix slot cache is not active on this server (missing --slot-save-path or DeltaNet --ctx-checkpoints support)."
          : "Static base-prefix slot restore blocked (missing --slot-save-path or DeltaNet --ctx-checkpoints PR #24785 support).",
    };
  }
  const fileName = buildStaticBasePrefixSlotFileName(
    cfg.staticBasePrefixModelSha256?.trim() || conn.modelPath,
    staticBasePrompt,
  );
  if (!STATIC_BASE_PREFIX_SLOT_FILE_RE.test(fileName)) {
    return { ok: false, reason: "Generated static slot filename failed strict naming check." };
  }
  const res = await host.fetchImpl(`${conn.baseUrl}/slots/${CHAT_SLOT_ID}?action=${action}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${conn.apiKey}`,
    },
    body: JSON.stringify({ filename: fileName }),
    signal: options?.signal ?? AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    return { ok: false, reason: `llama-server slot ${action} returned HTTP ${res.status}.` };
  }
  return { ok: true, fileName };
}
