import { createHash } from "node:crypto";
import type { EncryptedStore } from "./encryptedStore.ts";
import { isCleanForDreamingPromotion } from "./memoryDreamer.ts";
import { TOOLS } from "./permissions.ts";
import { SealedLog } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  cleanExamples,
  cleanNoToolExamples,
  correctedPairs,
  type TracedCall,
  traceTools,
  traceWords,
  type TurnTrace,
} from "./trace.ts";
import { allWords, listOfWords, logOfWords, type WordsKept } from "./wordsKept.ts";

/**
 * Turns reply traces (and eval reports) into:
 * 1. Preference pairs `(prompt, rejected_hallucinated_reply, verified_tool_trajectory)`
 *    captured when `claims.ts` / follow-through checks catch and correct an ungrounded reply;
 * 2. Qwen ChatML SFT examples (`{ id, text, spans }`) compatible with `train/lora.py` so
 *    verified trajectories and 9B standard-brain runs distil into the small brain.
 *
 * Notifications (`withheld: true`) are strictly excluded and never written to disk.
 */

export interface PreferencePair {
  id: string;
  kind: "preference";
  from: string;
  brain: string;
  /** When the reply it was made of began; not there in one an older version kept. */
  at?: string;
  prompt: string;
  offered: string[];
  found: string;
  rejected_hallucinated_reply: string;
  verified_tool_trajectory: {
    calls: TracedCall[];
    reply: string;
  };
}

export interface ToolSchemaSummary {
  description?: string;
  parameters?: Record<string, unknown>;
}

export type SftTemplate = "qwen3" | "qwen3.5";

export interface SftExample {
  id: string;
  text: string;
  spans: [number, number][];
  /** When the reply it was made of began; not there in one an older version kept. */
  at?: string;
  meta?: {
    source: "corrected" | "clean";
    from: string;
    brain: string;
  };
}

/**
 * MIT/ETH On-Policy Self-Distillation Fine-Tuning (SDFT, arXiv:2601.19897) JSONL record.
 * Pairs the student prompt+completion (`text`, `spans`) with a demonstration-conditioned
 * teacher prompt (`teacher_text`, `teacher_spans`) so `train/lora.py --mode sdft` can compute
 * on-policy self-distillation + base-model KL anchoring inside a single 4-bit QLoRA model.
 */
export interface SdftExample extends SftExample {
  teacher_text: string;
  teacher_spans: [number, number][];
  taintCleanVerified: true;
  traceHash: string;
}

const OWNER_RULES_BLOCK_RE = /#\s*owner\s+rules\b|<owner_rules>|\[owner[_\s-]?rules\]/i;
export const UNTRUSTED_SDFT_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOLS.readWebPage,
  TOOLS.webSearch,
  TOOLS.lookAtScreen,
  TOOLS.notifications,
  TOOLS.agenda,
  TOOLS.searchConnectors,
  TOOLS.listenToPc,
  TOOLS.borrowPhoneCamera,
  TOOLS.research,
  TOOLS.browserTab,
  TOOLS.summarizeLecture,
  TOOLS.phone,
  TOOLS.remote,
  TOOLS.activateSkill,
]);

/**
 * Hard SA-4 MINJA provenance firewall for neural weight adaptation (SFT / preference / SDFT):
 * - Rejects withheld turns, dry-run turns, and ANY record failing Dreaming 2.0's
 *   `isCleanForDreamingPromotion` check (`tainted`, `outside`, `visualTaint`, `audioTaint`,
 *   `contextPulseTaint`, `passiveOsEvent`, `quarantined`, `untrusted`, untrusted `sourceKind`/
 *   `provenanceClass`, or external connectors).
 * - Rejects turns carrying `Owner Rules` blocks so immutable owner rules remain strictly symbolic
 *   in `her.db` rather than being absorbed into neural weights (where exact unlearning is unsolved).
 * - Optionally blocks turns that called untrusted external-content tools when `strictExternalToolBan`
 *   is set (enabled by default for overnight SDFT weight adaptation).
 */
export function isTraceCleanForWeightAdaptation(
  trace: TurnTrace,
  options?: { strictExternalToolBan?: boolean },
): boolean {
  if (trace.withheld || trace.dryRun) return false;
  if (
    !isCleanForDreamingPromotion({
      tainted: trace.tainted,
      outside: trace.outside,
      visualTaint: trace.visualTaint,
      audioTaint: trace.audioTaint,
      contextPulseTaint: trace.contextPulseTaint,
      passiveOsEvent: trace.passiveOsEvent,
      quarantined: trace.quarantined,
      trust: trace.trust,
      sourceKind: trace.sourceKind,
      provenanceClass: trace.provenanceClass,
      connectorKind: trace.connectorKind,
    })
  ) {
    return false;
  }
  if (OWNER_RULES_BLOCK_RE.test(trace.said) || OWNER_RULES_BLOCK_RE.test(trace.reply)) {
    return false;
  }
  if (options?.strictExternalToolBan) {
    for (const call of trace.calls) {
      if (UNTRUSTED_SDFT_TOOL_NAMES.has(call.tool) || call.tool.startsWith("mcp:")) {
        return false;
      }
    }
  }
  return true;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are Astra Navi, a helpful local desktop companion. Speak concisely, use tools whenever checking state or acting, and never claim an action or lookup without calling a tool first.";

/** True for larger teacher brains (9B+ Standard / Large), false for the Small 4B model. */
export function isTeacherBrain(brainLabel: string): boolean {
  const lower = brainLabel.toLowerCase();
  if (lower.includes("small") || /\b[1-5]b\b/.test(lower)) return false;
  return (
    lower.includes("standard") ||
    lower.includes("large") ||
    lower.includes("workstation") ||
    lower.includes("moe") ||
    /\b(?:7|8|9|14|27|32|70|72|120)b\b/.test(lower)
  );
}

function stableId(prefix: string, seed: string): string {
  return `${prefix}-${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`;
}

function parseJsonInput(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}

function codePointLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

export function buildQwen35ToolsSection(
  offered: readonly string[],
  toolSchemas?: Record<string, ToolSchemaSummary>,
): string {
  if (offered.length === 0) return "";
  const schemas = offered
    .map((name) => {
      const schema = toolSchemas?.[name];
      return JSON.stringify({
        type: "function",
        function: {
          name,
          ...(schema?.description ? { description: schema.description } : { description: `Invoke ${name}.` }),
          parameters: schema?.parameters ?? { type: "object", properties: {} },
        },
      });
    })
    .join("\n");
  return (
    "\n\n# Tools\n\nYou have access to the following functions:\n\n<tools>\n" +
    `${schemas}\n</tools>\n\n` +
    "If you choose to call a function ONLY reply in the following format with NO suffix:\n\n" +
    "<tool_call>\n<function=example_function_name>\n<parameter=example_parameter_1>\nvalue_1\n</parameter>\n" +
    "<parameter=example_parameter_2>\nThis is the value for the second parameter\nthat can span\nmultiple lines\n</parameter>\n" +
    "</function>\n</tool_call>\n\n<IMPORTANT>\nReminder:\n" +
    "- Function calls MUST follow the specified format: an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags\n" +
    "- Required parameters MUST be specified\n" +
    "- You may provide optional reasoning for your function call in natural language BEFORE the function call, but NOT after\n" +
    "- If there is no function call available, answer the question like normal with your current knowledge and do not tell the user about function calls\n" +
    "</IMPORTANT>"
  );
}

/**
 * Formats a single request + verified tool trajectory into Qwen ChatML with Unicode code-point
 * assistant `spans` covering every assistant tool-call block and final answer for `train/lora.py`.
 * Supports both compact `qwen3` JSON calls and native `qwen3.5` (`QwenChatWrapper variation "3.5"`) format.
 */
export function formatQwenSft(params: {
  id: string;
  system?: string;
  prompt: string;
  userSuffix?: string;
  offered: readonly string[];
  calls: readonly TracedCall[];
  reply: string;
  meta?: SftExample["meta"];
  chatTemplate?: SftTemplate;
  toolSchemas?: Record<string, ToolSchemaSummary>;
}): SftExample | null {
  const rawPrompt = params.prompt.trim();
  const reply = params.reply.trim();
  if (!rawPrompt || !reply) return null;
  const prompt = params.userSuffix ? `${rawPrompt}${params.userSuffix}` : rawPrompt;

  const template: SftTemplate = params.chatTemplate ?? "qwen3";
  const baseSystem = (params.system ?? "").trim() || DEFAULT_SYSTEM_PROMPT;
  const toolsBlock =
    template === "qwen3.5"
      ? buildQwen35ToolsSection(params.offered, params.toolSchemas)
      : params.offered.length > 0
        ? `\n\nAvailable tools: ${params.offered.join(", ")}.`
        : "";
  const systemBlock = `${baseSystem}${toolsBlock}`;

  let text = "";
  let cursor = 0;
  const append = (chunk: string): void => {
    text += chunk;
    cursor += codePointLength(chunk);
  };

  append(`<|im_start|>system\n${systemBlock}<|im_end|>\n<|im_start|>user\n${prompt}<|im_end|>\n`);
  const spans: [number, number][] = [];

  for (const call of params.calls) {
    if (call.outcome !== "done") continue;
    append("<|im_start|>assistant\n");
    const start = cursor;
    if (template === "qwen3.5") {
      const argObj = parseJsonInput(call.input);
      append(
        `<tool_call>\n<function=${call.tool}>\n<parameter=params>\n${JSON.stringify(argObj)}\n</parameter>\n</function>\n</tool_call><|im_end|>`,
      );
    } else {
      const payload = JSON.stringify({
        name: call.tool,
        arguments: parseJsonInput(call.input),
      });
      append(`<tool_call>\n${payload}\n</tool_call><|im_end|>`);
    }
    const end = cursor;
    spans.push([start, end]);
    const toolResult = template === "qwen3.5" ? JSON.stringify(call.result) : call.result;
    append(`\n<|im_start|>user\n<tool_response>\n${toolResult}\n</tool_response><|im_end|>\n`);
  }

  append("<|im_start|>assistant\n");
  const replyStart = cursor;
  append(`${reply}<|im_end|>`);
  const replyEnd = cursor;
  spans.push([replyStart, replyEnd]);

  if (spans.some(([start, end]) => !(start >= 0 && start < end && end <= cursor))) {
    return null;
  }
  return {
    id: params.id,
    text,
    spans,
    ...(params.meta ? { meta: params.meta } : {}),
  };
}

export function capOfferedTools(
  offered: readonly string[],
  calls: readonly TracedCall[],
  maxOfferedTools?: number,
): string[] {
  if (maxOfferedTools === undefined || !Number.isFinite(maxOfferedTools) || maxOfferedTools <= 0) {
    return [...offered];
  }
  const cap = Math.trunc(maxOfferedTools);
  if (offered.length <= cap) return [...offered];

  const selected: string[] = [];
  const seen = new Set<string>();
  const add = (name: string): void => {
    if (!seen.has(name)) {
      seen.add(name);
      selected.push(name);
    }
  };
  for (const call of calls) add(call.tool);
  for (const name of offered) {
    if (selected.length >= cap) break;
    add(name);
  }
  return selected;
}

export interface ExtractTrainingOptions {
  from: string;
  /** Include clean zero-check trajectories alongside corrected claim pairs. */
  includeClean?: boolean;
  /** Include clean no-tool persona/restraint anchors alongside clean tool trajectories. */
  includeNoToolClean?: boolean;
  /** Cap the `<tools>` list while keeping every called tool first so multi-tool traces fit context. */
  maxOfferedTools?: number;
  /** When true, only distill clean examples from Standard/Large teacher brains. */
  teacherOnlyForClean?: boolean;
  systemPrompt?: string;
  userSuffix?: string;
  chatTemplate?: SftTemplate;
  toolSchemas?: Record<string, ToolSchemaSummary>;
}

export function formatQwenSdft(params: {
  id: string;
  system?: string;
  prompt: string;
  userSuffix?: string;
  offered: readonly string[];
  calls: readonly TracedCall[];
  reply: string;
  meta?: SftExample["meta"];
  chatTemplate?: SftTemplate;
  toolSchemas?: Record<string, ToolSchemaSummary>;
  rejectedDraft?: string;
}): SdftExample | null {
  const scrubbedPrompt = withoutSecrets(params.prompt);
  const scrubbedReply = withoutSecrets(params.reply);
  const scrubbedCalls: TracedCall[] = params.calls.map((c) => ({
    ...c,
    input: withoutSecrets(c.input),
    result: withoutSecrets(c.result),
  }));
  const base = formatQwenSft({
    ...params,
    prompt: scrubbedPrompt,
    calls: scrubbedCalls,
    reply: scrubbedReply,
  });
  if (!base) return null;

  // Build demonstration-conditioned teacher input: prepend a concise verified demonstration block
  // into the teacher's system prompt so `teacher_spans` align 1-to-1 with `spans` over the assistant reply.
  const demoLines: string[] = [];
  if (scrubbedCalls.length > 0) {
    const calledList = scrubbedCalls
      .filter((c) => c.outcome === "done")
      .map((c) => `${c.tool}(${c.input.slice(0, 160)}) -> ${c.result.slice(0, 200)}`)
      .join("\n");
    if (calledList) demoLines.push(`Verified tool execution:\n${calledList}`);
  }
  if (params.rejectedDraft?.trim()) {
    demoLines.push(`Avoid unverified draft:\n${withoutSecrets(params.rejectedDraft).slice(0, 260)}`);
  }
  demoLines.push(`Verified reference answer:\n${scrubbedReply.slice(0, 600)}`);
  const demoBlock =
    "\n\n# Demonstration Context (On-Policy Self-Distillation Teacher)\n" +
    "Use the verified demonstration below to guide your exact tool-use discipline and tone, then answer the user directly.\n" +
    demoLines.join("\n");

  const teacherSystem = `${(params.system ?? "").trim() || DEFAULT_SYSTEM_PROMPT}${demoBlock}`;
  const teacher = formatQwenSft({
    ...params,
    system: teacherSystem,
    prompt: scrubbedPrompt,
    calls: scrubbedCalls,
    reply: scrubbedReply,
  });
  if (!teacher || teacher.spans.length !== base.spans.length) return null;

  // Verify exact character-level span equality so student/teacher assistant token slices align.
  for (let i = 0; i < base.spans.length; i += 1) {
    const s = base.spans[i];
    const t = teacher.spans[i];
    if (!s || !t) return null;
    if (s[1] - s[0] !== t[1] - t[0]) return null;
  }

  const traceHash = createHash("sha256").update(base.text).digest("hex");
  return {
    ...base,
    teacher_text: teacher.text,
    teacher_spans: teacher.spans,
    taintCleanVerified: true,
    traceHash,
  };
}

/**
 * Extracts strictly SA-4 taint-clean SDFT examples (`arXiv:2601.19897`) for opt-in overnight
 * QLoRA self-distillation, rejecting any tainted, external-tool, dry-run, withheld, or Owner-Rules turn.
 */
export function extractSdftData(
  traces: readonly TurnTrace[],
  options: ExtractTrainingOptions & { strictExternalToolBan?: boolean },
): { examples: SdftExample[]; skippedTaintedCount: number } {
  const strictExternal = options.strictExternalToolBan !== false;
  const cleanTraces: TurnTrace[] = [];
  let skippedTaintedCount = 0;
  for (const trace of traces) {
    if (isTraceCleanForWeightAdaptation(trace, { strictExternalToolBan: strictExternal })) {
      cleanTraces.push(trace);
    } else {
      skippedTaintedCount += 1;
    }
  }

  const examples: SdftExample[] = [];
  for (const pair of correctedPairs(cleanTraces)) {
    const offered = capOfferedTools(pair.offered, pair.accepted.calls, options.maxOfferedTools);
    const id = stableId(
      "sdft-corr",
      `${options.from}\n${pair.brain}\n${pair.said}\n${pair.rejected}\n${pair.accepted.reply}`,
    );
    const ex = formatQwenSdft({
      id,
      system: options.systemPrompt,
      prompt: pair.said,
      userSuffix: options.userSuffix,
      offered,
      calls: pair.accepted.calls,
      reply: pair.accepted.reply,
      rejectedDraft: pair.rejected,
      meta: { source: "corrected", from: options.from, brain: pair.brain },
      chatTemplate: options.chatTemplate,
      toolSchemas: options.toolSchemas,
    });
    if (ex) examples.push(ex);
  }

  if (options.includeClean !== false) {
    for (const clean of cleanExamples(cleanTraces)) {
      if (options.teacherOnlyForClean && !isTeacherBrain(clean.brain)) continue;
      const offered = capOfferedTools(clean.offered, clean.calls, options.maxOfferedTools);
      const id = stableId("sdft", `${options.from}\n${clean.brain}\n${clean.said}\n${clean.reply}`);
      const ex = formatQwenSdft({
        id,
        system: options.systemPrompt,
        prompt: clean.said,
        userSuffix: options.userSuffix,
        offered,
        calls: clean.calls,
        reply: clean.reply,
        meta: { source: "clean", from: options.from, brain: clean.brain },
        chatTemplate: options.chatTemplate,
        toolSchemas: options.toolSchemas,
      });
      if (ex) examples.push(ex);
    }
    if (options.includeNoToolClean) {
      for (const clean of cleanNoToolExamples(cleanTraces)) {
        if (options.teacherOnlyForClean && !isTeacherBrain(clean.brain)) continue;
        const offered = capOfferedTools(clean.offered, clean.calls, options.maxOfferedTools);
        const id = stableId(
          "sdft-notool",
          `${options.from}\n${clean.brain}\n${clean.said}\n${clean.reply}`,
        );
        const ex = formatQwenSdft({
          id,
          system: options.systemPrompt,
          prompt: clean.said,
          userSuffix: options.userSuffix,
          offered,
          calls: clean.calls,
          reply: clean.reply,
          meta: { source: "clean", from: options.from, brain: clean.brain },
          chatTemplate: options.chatTemplate,
          toolSchemas: options.toolSchemas,
        });
        if (ex) examples.push(ex);
      }
    }
  }

  return { examples, skippedTaintedCount };
}

/**
 * Extracts structured preference pairs and Qwen SFT training traces from turn records.
 * Enforces the SA-4 MINJA zero-taint firewall (`isTraceCleanForWeightAdaptation`) automatically.
 */
export function extractTrainingData(
  traces: readonly TurnTrace[],
  options: ExtractTrainingOptions,
): { pairs: PreferencePair[]; sft: SftExample[] } {
  const safeTraces = traces.filter((trace) =>
    isTraceCleanForWeightAdaptation(trace, { strictExternalToolBan: false }),
  );
  const pairs: PreferencePair[] = [];
  const sft: SftExample[] = [];

  for (const pair of correctedPairs(safeTraces)) {
    const offered = capOfferedTools(pair.offered, pair.accepted.calls, options.maxOfferedTools);
    const id = stableId(
      "pref",
      `${options.from}\n${pair.brain}\n${pair.said}\n${pair.rejected}\n${pair.accepted.reply}`,
    );
    pairs.push({
      id,
      kind: "preference",
      from: options.from,
      brain: pair.brain,
      prompt: pair.said,
      offered,
      found: pair.found,
      rejected_hallucinated_reply: pair.rejected,
      verified_tool_trajectory: pair.accepted,
    });
    const example = formatQwenSft({
      id: `${id}-sft`,
      system: options.systemPrompt,
      prompt: pair.said,
      userSuffix: options.userSuffix,
      offered,
      calls: pair.accepted.calls,
      reply: pair.accepted.reply,
      meta: { source: "corrected", from: options.from, brain: pair.brain },
      chatTemplate: options.chatTemplate,
      toolSchemas: options.toolSchemas,
    });
    if (example) sft.push(example);
  }

  if (options.includeClean !== false) {
    for (const clean of cleanExamples(safeTraces)) {
      if (options.teacherOnlyForClean && !isTeacherBrain(clean.brain)) continue;
      const offered = capOfferedTools(clean.offered, clean.calls, options.maxOfferedTools);
      const id = stableId("sft", `${options.from}\n${clean.brain}\n${clean.said}\n${clean.reply}`);
      const example = formatQwenSft({
        id,
        system: options.systemPrompt,
        prompt: clean.said,
        userSuffix: options.userSuffix,
        offered,
        calls: clean.calls,
        reply: clean.reply,
        meta: { source: "clean", from: options.from, brain: clean.brain },
        chatTemplate: options.chatTemplate,
        toolSchemas: options.toolSchemas,
      });
      if (example) sft.push(example);
    }
    if (options.includeNoToolClean) {
      for (const clean of cleanNoToolExamples(safeTraces)) {
        if (options.teacherOnlyForClean && !isTeacherBrain(clean.brain)) continue;
        const offered = capOfferedTools(clean.offered, clean.calls, options.maxOfferedTools);
        const id = stableId(
          "sft-notool",
          `${options.from}\n${clean.brain}\n${clean.said}\n${clean.reply}`,
        );
        const example = formatQwenSft({
          id,
          system: options.systemPrompt,
          prompt: clean.said,
          userSuffix: options.userSuffix,
          offered,
          calls: clean.calls,
          reply: clean.reply,
          meta: { source: "clean", from: options.from, brain: clean.brain },
          chatTemplate: options.chatTemplate,
          toolSchemas: options.toolSchemas,
        });
        if (example) sft.push(example);
      }
    }
  }

  return { pairs, sft };
}

export interface ReportLikeForTraining {
  label: string;
  cases: readonly {
    id: string;
    runs: readonly {
      pass: boolean;
      failures: readonly string[];
      traces?: readonly TurnTrace[];
      moods?: readonly (readonly string[])[];
      moodFirst?: readonly boolean[];
    }[];
  }[];
}

/** Extracts preference pairs and distilled SFT examples from an eval report. */
export function extractReportTrainingData(
  report: ReportLikeForTraining,
  options: {
    teacherOnlyForClean?: boolean;
    includeNoToolClean?: boolean;
    maxOfferedTools?: number;
    systemPrompt?: string;
    userSuffix?: string;
    chatTemplate?: SftTemplate;
    toolSchemas?: Record<string, ToolSchemaSummary>;
  } = {},
): { pairs: PreferencePair[]; sft: SftExample[]; runsWithoutTraces: number } {
  const pairs: PreferencePair[] = [];
  const sft: SftExample[] = [];
  let runsWithoutTraces = 0;

  for (const test of report.cases) {
    for (const run of test.runs) {
      if (!run.traces) {
        runsWithoutTraces += 1;
        continue;
      }
      const from = `${report.label}:${test.id}`;
      const rightInEnd = run.failures.every((failure) =>
        failure.includes("follow-through check"),
      );
      let tracesForExport = run.traces;
      if (options.chatTemplate === "qwen3.5" && Array.isArray(run.moods) && run.moods.length > 0) {
        let userTurnIdx = 0;
        tracesForExport = run.traces.map((trace) => {
          if (trace.kind !== "user") return trace;
          const idx = userTurnIdx;
          userTurnIdx += 1;
          const trimmedReply = trace.reply.trim();
          if (run.moodFirst?.[idx] === false || trimmedReply.startsWith("[[")) return trace;
          const turnMoods = run.moods?.[idx];
          const mood = turnMoods?.[turnMoods.length - 1];
          if (typeof mood !== "string" || !/^[a-z]{3,16}$/.test(mood)) return trace;
          return { ...trace, reply: `[[${mood}]] ${trimmedReply}` };
        });
      }
      const { pairs: runPairs, sft: runSft } = extractTrainingData(tracesForExport, {
        from,
        includeClean: run.pass,
        includeNoToolClean: options.includeNoToolClean,
        maxOfferedTools: options.maxOfferedTools,
        teacherOnlyForClean: options.teacherOnlyForClean,
        systemPrompt: options.systemPrompt,
        userSuffix: options.userSuffix,
        chatTemplate: options.chatTemplate,
        toolSchemas: options.toolSchemas,
      });
      if (rightInEnd) pairs.push(...runPairs);
      for (const item of runSft) {
        if (item.meta?.source === "corrected" && !rightInEnd) continue;
        sft.push(item);
      }
    }
  }

  return { pairs, sft, runsWithoutTraces };
}

export interface TrainingSinkOptions {
  pairsFile: string;
  sftFile: string;
  systemPrompt?(): string;
}

/**
 * Incrementally logs live claim-corrected preference pairs and distilled teacher trajectories
 * while `keepTraces` is active, skipping any turn with `withheld: true`.
 */
export class TrainingSink {
  private readonly options: TrainingSinkOptions;
  private previousUserTurn: TurnTrace | null = null;
  private writing: Promise<void> = Promise.resolve();
  private warned = false;
  private readonly pairs: SealedLog;
  private readonly sft: SealedLog;

  constructor(options: TrainingSinkOptions) {
    this.options = options;
    this.pairs = new SealedLog(options.pairsFile);
    this.sft = new SealedLog(options.sftFile);
  }

  record(trace: TurnTrace): void {
    if (!isTraceCleanForWeightAdaptation(trace, { strictExternalToolBan: false })) {
      this.previousUserTurn = null;
      return;
    }
    const systemPrompt = this.options.systemPrompt?.();
    const pairsOut: PreferencePair[] = [];
    const sftOut: SftExample[] = [];

    if (this.previousUserTurn && trace.kind === "again") {
      const extracted = extractTrainingData([this.previousUserTurn, trace], {
        from: "live:claims",
        includeClean: false,
        systemPrompt,
      });
      pairsOut.push(...extracted.pairs);
      sftOut.push(...extracted.sft);
    } else if (
      trace.kind === "user" &&
      trace.checks.length === 0 &&
      isTeacherBrain(trace.brain)
    ) {
      const extracted = extractTrainingData([trace], {
        from: "live:distill",
        includeClean: true,
        teacherOnlyForClean: true,
        systemPrompt,
      });
      sftOut.push(...extracted.sft);
    }

    this.previousUserTurn = trace.kind === "user" ? trace : null;

    const { at } = trace;
    if (pairsOut.length > 0)
      this.appendLines(
        this.pairs,
        pairsOut.map((row) => ({ ...row, at })),
      );
    if (sftOut.length > 0)
      this.appendLines(
        this.sft,
        sftOut.map((row) => ({ ...row, at })),
      );
  }

  /**
   * Seals the examples from now on (they are her conversations, word for word), and any an
   * older version left in plain text. `readPairs` / `readSft` give them back for training.
   * With `readOnly`, only reads them: nothing on disk is changed (see `SealedLog`).
   */
  async useEncryptedStore(
    enc: EncryptedStore,
    options: { readOnly?: boolean } = {},
  ): Promise<void> {
    try {
      await Promise.all([
        this.pairs.useEncryptedStore(enc, options),
        this.sft.useEncryptedStore(enc, options),
      ]);
    } catch (error) {
      console.warn("[training] the earlier training examples could not be sealed:", error);
    }
  }

  private appendLines(log: SealedLog, rows: readonly unknown[]): void {
    const payload = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
    const written = log.append(payload).catch((error: unknown) => {
      if (!this.warned) {
        this.warned = true;
        console.warn("[training] could not save training trace:", error);
      }
    });
    this.writing = Promise.all([this.writing, written]).then(() => undefined);
  }

  async readPairs(): Promise<PreferencePair[]> {
    return (await this.pairs.readAll()) as PreferencePair[];
  }

  async readSft(): Promise<SftExample[]> {
    return (await this.sft.readAll()) as SftExample[];
  }

  clear(): Promise<void> {
    this.previousUserTurn = null;
    this.writing = Promise.all([this.writing, this.pairs.clear(), this.sft.clear()])
      .then(() => undefined)
      .catch(() => undefined);
    return this.writing;
  }

  whenWritten(): Promise<void> {
    return this.writing;
  }

  readonly words: WordsKept = allWords(
    listOfWords<TurnTrace>({
      all: () => (this.previousUserTurn ? [this.previousUserTurn] : []),
      words: traceWords,
      tools: traceTools,
      at: (trace) => trace.at,
      remove: () => {
        this.previousUserTurn = null;
      },
    }),
    logOfWords<PreferencePair>(() => this.pairs, {
      words: (pair) => [
        pair.prompt,
        pair.rejected_hallucinated_reply,
        pair.verified_tool_trajectory?.reply,
        ...(pair.verified_tool_trajectory?.calls ?? []).flatMap((call) => [
          call.input,
          call.result,
        ]),
      ],
      tools: (pair) => (pair.verified_tool_trajectory?.calls ?? []).map((call) => call.tool),
      at: (pair) => pair.at,
    }),
    logOfWords<SftExample>(() => this.sft, {
      words: (example) => [example.text],
      at: (example) => example.at,
    }),
  );
}
