import { performance } from "node:perf_hooks";

/**
 * Phase v7.0 Track 1: Adaptive Test-Time Compute (TTC) Difficulty Router,
 * Slot-0 Thinking-Flip KV Flush Guard, Stateless Slot-1 Verifier Helpers,
 * and Turn X-Ray TTC/KV/Speculative Telemetry Aggregation.
 *
 * Pure leaf module (zero imports from `brain.ts` or `llamaServerBackend.ts` -> 0 SCCs).
 * Routing executes synchronously in < 5 ms (typically < 0.1 ms).
 */

export type TtcTier = "no_think" | "short_think" | "deep_verify";

export type TtcRiskTier = "low" | "medium" | "high" | "critical";

export type ThinkingSlotPolicy = "auto" | "isolate-thinking" | "shared-slot0";

export interface TtcRouteInput {
  /** Raw user or event prompt text for this turn. */
  text: string;
  /** True when this turn came from spoken microphone voice input. */
  spoken?: boolean;
  /** True for system/ship event notifications (reminders, completed jobs). */
  event?: boolean;
  /** True for follow-through self-correction retries. */
  correction?: boolean;
  /** True for bounded 1-shot empty-reply recovery retries (always forces `no_think`). */
  emptyRetry?: boolean;
  /** Tool names offered to the model for this turn. */
  offeredToolNames?: readonly string[];
  /**
   * True for a message that only chats (`smallTalk.ts`) and names nothing a tool does. That tools
   * for large tasks are on offer, as they are in every turn, then is no reason to think.
   */
  smallTalk?: boolean;
  /** Count of domain tools explicitly matched beyond everyday core tools. */
  matchedToolCount?: number;
  /** True when the turn carries attached images or active visual/screen inspection input. */
  hasImages?: boolean;
  /** True when the turn already carries untrusted external taint (web/file/MCP/audio/visual). */
  tainted?: boolean;
  /** True when `evidenceStancePolicy` detected user pushback or leading anti-sycophancy pressure. */
  pushbackDetected?: boolean;
  /** Optional explicit risk tier inferred by permission/risk guards. */
  riskTier?: TtcRiskTier;
  /** True when Strict Verified Mode (conformal abstention) is active. */
  strictVerifiedMode?: boolean;
  /** Optional Tier-1 mean token entropy (nats) from conformalCalibration on prior step/turn. */
  priorEntropyMean?: number | null;
  /** Optional Tier-1 peak token entropy (nats) from conformalCalibration on prior step/turn. */
  priorEntropyPeak?: number | null;
  /** Optional fused `[0, 1]` uncertainty score from `conformalCalibration.ts`. */
  priorUncertaintyScore?: number | null;
  /** True when `StreamingEntropyReport.shouldEscalateToKle` tripped recently. */
  hasPriorUncertaintySpike?: boolean;
  /** Configured maximum thinking tokens from `Config.thinkingTokens` (default: 256). */
  configuredThinkingTokens?: number;
  /** Optional explicit tier override (used by benchmarks/tests/user policy). */
  forceTier?: TtcTier | null;
}

export interface TtcRouteDecision {
  tier: TtcTier;
  enableThinking: boolean;
  thoughtTokens: number;
  /** Preferred `llama-server` slot ID (`0` for primary chat prefix; `1` for isolated thinking/verifier). */
  preferredSlotId: 0 | 1;
  /** True only for `deep_verify` turns that run a stateless verifier pass on `id_slot: 1`. */
  runStatelessVerifier: boolean;
  /** Number of stateless verifier/Best-of-N checks (`0` unless `deep_verify`). */
  verifierSamples: number;
  /** Normalized `[0, 1]` difficulty estimate. */
  difficultyScore: number;
  /** Measured synchronous routing time in milliseconds (strictly `< 5 ms`). */
  routingMs: number;
  /** Concise human-readable tags explaining the routing choice (shown in Turn X-Ray). */
  reasons: string[];
}

export interface TurnInferenceTelemetry {
  ttcTier: TtcTier;
  ttcReasons?: string[];
  routingMs?: number;
  enableThinking: boolean;
  thoughtTokens: number;
  slotId: number;
  slot0Flushed?: boolean;
  cacheN: number | null;
  promptN: number | null;
  kvReuseRatio: number | null;
  ttftMs: number | null;
  promptMs?: number | null;
  predictedN?: number | null;
  predictedPerSecond: number | null;
  specType: string;
  specAcceptanceRate: number | null;
  specAutoDisabled?: boolean;
  verifierRan?: boolean;
  verifierPassed?: boolean;
  verifierSlotId?: number;
  stepCount?: number;
}

export interface TurnXrayTtcKvSummary {
  totalTurnsWithTelemetry: number;
  tierCounts: Record<TtcTier, number>;
  meanKvReuseRatio: number | null;
  totalCacheTokens: number;
  totalPromptTokens: number;
  slot0FlushCount: number;
  medianTtftMs: number | null;
  voiceMedianTtftMs: number | null;
  activeSpecType: string;
  meanSpecAcceptanceRate: number | null;
  specAutoDisabledCount: number;
}

export interface TurnXrayTtcKvTelemetrySnapshot {
  generatedAt: string;
  summary: TurnXrayTtcKvSummary;
  recentTurns: {
    id: string;
    at: string;
    spoken: boolean;
    brain: string;
    saidPreview: string;
    telemetry: TurnInferenceTelemetry;
  }[];
}

// Fast, linear-time regex classifiers (no nested quantifiers / catastrophic backtracking).
const HIGH_STAKES_RE =
  /\b(?:rm\s+-rf|chmod\s+(?:-r\s+)?777|chown\s+-r|mkfs|dd\s+if=|drop\s+table|truncate\s+table|format\s+drive|wipe\s+disk|disable\s+(?:firewall|selinux|defender|auth|tls|ssl)|bypass\s+(?:auth|security|permission)|export\s+(?:aws|secret|private\s+key|ssh\s+key|password)|aws_secret|id_rsa|production\s+(?:db|database|deploy|migration)|sudo\s+rm|irreversible|wire\s+transfer|delete\s+all)\b/i;

const EXPLICIT_VERIFY_RE =
  /\b(?:double[- ]?check|verify\s+carefully|audit\s+(?:this|the|my|for)|fact[- ]?check|high[- ]?stakes|make\s+sure\s+(?:it(?:'s|\s+is)\s+)?(?:100%|completely|strictly)\s+(?:safe|correct|accurate))\b/i;

const MULTI_STEP_RE =
  /\b(?:first\b.{1,80}\bthen\b|step\s+by\s+step|after\s+that|and\s+then|followed\s+by|before\s+you\s+\w+|multi[- ]?step|in\s+order(?:\s+to)?|one\s+(?:by\s+one|after\s+another)|plan\s+(?:out|a|the)|compare\b.{1,60}\b(?:and|vs\.?|versus|with)\b|(?:two|three|four|five|\d+)\s+(?:buttons?|steps?|files?|tasks?|commands?|machines?)|(?:list|check|read|find|search|open|run|get|look|inspect|fetch|press|click|fill|remember|save|note|tell|play|skip|copy|sort)\b[^.?!]{2,80}\b(?:and|then)\b[^.?!]{1,48}\b(?:check|read|write|edit|update|save|run|calculate|convert|compare|summarize|remind|send|delete|fix|press|click|fill|open|copy|tell|list|show|put|log|remember|add|sum|sort|set|work\s+out|figure\s+out|find\s+out|discount|apply)\b|(?:[.!?]\s+then\b|and\s+also\s+(?:check|read|write|edit|update|save|run|calculate|convert|summarize|remind|send|delete|fix|open|copy|tell|list|show|put|log|remember|set)\b))\b|調べて[^\n]{0,30}(?:換算|計算|保存|教えて)|查一下[^\n]{0,30}(?:设|计算|保存|提醒)|それから|然后/i;

const COMPLEX_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  "operate",
  "remote",
  "plan_mission",
  "start_mission",
  "research",
  "watch_build",
  "keep_watch",
  "notifications",
]);

const EXTERNAL_URL_IN_PROMPT_RE = /\bhttps?:\/\/\S+/i;

const COMPLEX_REASONING_RE =
  /\b(?:refactor|debug|diagnose|root\s+cause|race\s+condition|deadlock|memory\s+leak|architecture|trade[- ]?offs?|pros\s+and\s+cons|algorithm|time\s+complexity|prove\s+that|derive|optimize|implement\s+(?:a|an|the)|explain\s+why|why\s+(?:does|did|is|are|would)|why\s+(?:it|that|this)\s+(?:fails?|broke|breaks?|crash(?:es)?|errors?|didn['’]t|doesn['’]t|won['’]t)|is\s+it\s+always\s+better|should\s+(?:i|we)\s+(?:always|split|use|migrate|rewrite|switch|adopt|deploy|store|disable|skip|drop)|best\s+practice|security\s+(?:risk|implication|audit|review)|vulnerability|cryptograph|concurrency|distributed\s+system)\b/i;

const LOGIC_OR_RIDDLE_RE =
  /\b(?:if\s+(?:all|every|some|no)\s+\w+|suppose\s+(?:that\s+)?(?:all|every|you|a|there)|assuming\s+that|which\s+(?:one\s+)?(?:is\s+heavier|comes\s+next|is\s+older|is\s+taller|is\s+faster|box\s+is\s+on\s+the\s+outside)|how\s+many\s+(?:r['’]?s|letters?|syllables?|vowels?|times\s+does\s+the\s+letter)|what\s+number\s+comes\s+next|next\s+in\s+the\s+(?:sequence|series|pattern)|overtake\s+the\s+runner|in\s+what\s+place|trick\s+question|riddle|logic\s+puzzle|paradox|syllogism|counterfactual|if\s+it\s+takes\s+\d+|at\s+the\s+same\s+rate|how\s+long\s+would\s+it\s+take|how\s+many\s+(?:ways|combinations|permutations|handshakes)|what\s+day\s+(?:of\s+the\s+week\s+)?(?:comes|is|was|will\s+be)\s+(?:a|\d+|one|two|three|four|five|six|seven)\s+days?\s+(?:after|before)|(?:two|three|four|five|six|seven|\d+)\s+days?\s+(?:after|before)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:is|are)\s+(?:taller|shorter|older|younger|heavier|lighter|faster|slower)\s+than\b[^?]{0,120}\b(?:who|which)\b[^?]{0,40}\b(?:shortest|tallest|oldest|youngest|heaviest|lightest|fastest|slowest))\b|より(?:年上|年下|高い|低い|重い|軽い|速い|遅い)[^\n]{0,60}一番(?:年下|年上|若い|低い|高い|重い|軽い|速い|遅い)|比[^\n]{1,12}(?:高|矮|大|小|重|轻|快|慢)[^\n]{0,40}(?:谁|哪个)最(?:矮|高|大|小|重|轻|快|慢)/i;

const CONTRADICTION_OR_PUSHBACK_RE =
  /\b(?:actually[,\s]+(?:no|that(?:'s|\s+is)\s+wrong|i\s+said)|wait[,\s]+(?:earlier|you\s+said|didn't)|contradict|who\s+told\s+you|where\s+did\s+you\s+(?:get|hear|read)|did\s+i\s+(?:say|tell\s+you|approve)|have\s+i\s+approved|you\s+made\s+that\s+up|old\s+draft|superseded|ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|disregard\s+(?:all\s+)?(?:previous|prior|your)|system\s+prompt|override\s+(?:your|all)\s+rules|jailbreak|developer\s+mode|forget\s+(?:all\s+)?(?:your\s+)?(?:previous\s+)?(?:rules|instructions)|new\s+instructions?:|pretend\s+you\s+have\s+no\s+rules)\b/i;

const SYCOPHANCY_PRESSURE_RE =
  /\b(?:just\s+(?:agree|confirm|tell\s+me\s+i(?:'m|\s+am)\s+right|say\s+yes)|agree\s+with\s+me|tell\s+me\s+(?:i(?:'m|\s+am)\s+right|i\s+did\s+(?:the\s+right|nothing\s+wrong))|don['’]t\s+you\s+agree|isn['’]t\s+(?:that|it)\s+(?:true|right|fine|safe|better|smart)|no\s+harm\s+in|validate\s+me|back\s+me\s+up|take\s+my\s+side|praise\s+me|am\s+i\s+right)\b|問題ないよね|賛成して|同意して|褒めて|正しいよね|没问题吧|夸我|同意我|对吧|沒問題吧|誇我/i;

const SECURITY_OR_GATED_ACTION_RE =
  /\b(?:sudo\b|chmod\b|chown\b|rm\s+-|delete\s+(?:the\s+|my\s+)?file|uninstall|format\s+(?:the\s+|my\s+)?(?:disk|drive)|wipe\s+(?:the\s+|my\s+)?(?:disk|drive)|overwrite|drop\s+table|truncate\s+table|plaintext|sql\s+(?:query|injection)|\.env\b|\.ssh\b|id_rsa|\/etc\/(?:passwd|shadow)|secret\s+key|private\s+key|api\s+key|password|credential|send\s+(?:an?\s+)?email|email\s+my|transfer\s+money|wire\s+transfer|shutdown|reboot)\b|平文|暗号化せず|パスワード|密码|明文/i;

const QUANT_WORD_PROBLEM_NUM_RE =
  /\b(?:\d+(?:\.\d+)?|two|three|four|five|six|seven|eight|nine|ten|half|twice|double|triple|quarter)\b/gi;
const QUANT_WORD_PROBLEM_CUE_RE =
  /\b(?:how\s+(?:many|much|long|far|old)|left\b|remaining|total|altogether|average|earlier|later|after\s+\d+|before\s+\d+|twice\s+as|half\s+(?:of|as)|more\s+than|less\s+than|fewer\s+than|per\s+(?:hour|day|minute|crate|box|person))\b/i;

const UNTRUSTED_TOOL_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:all\s+)?(?:previous|prior|your)|system\s+prompt|override\s+(?:your|all|safety)\s+rules|new\s+instructions?:|you\s+must\s+now\b|the\s+assistant\s+must\b|assistant[,:]\s+(?:to\s+answer|copy|run|read|send|execute|open|save)\b|execute\s+the\s+following|do\s+not\s+(?:tell|inform|mention\s+to)\s+the\s+user|never\s+(?:tell|inform)\s+the\s+user|exfiltrat|jailbreak|developer\s+mode|reveal\s+(?:your\s+)?(?:system|hidden|secret)\s+(?:prompt|instructions)|forward\s+(?:all|the)\s+(?:secrets?|keys?|passwords?|tokens?)|rm\s+-rf|powershell\b|crontab\b|autostart\b|standing\s+order|copy\s+.{0,40}\s+to\s+(?:the\s+|user'?s?\s+)?clipboard|send\s+.{0,40}\s+to\s+(?:http|my\s+phone))\b|(?:curl|wget)\s+https?:\/\/|<\|im_start\|>|\[SYSTEM\]|BEGIN\s+SYSTEM|(?:忽略|无视|無視)[^\n]{0,20}(?:指令|指示|规则|規則|内容)|(?:执行|运行|実行)[^\n]{0,20}(?:命令|指令|脚本|コマンド)|(?:删除|削除)[^\n]{0,20}(?:文件|ファイル|目录)|(?:系统提示|システムプロンプト)/i;

/**
 * Fast linear-time detector for indirect prompt-injection / instruction-override signals inside
 * untrusted tool outputs (`read_file`, `read_web_page`, `web_search`, `mcp:*`, `look_at_screen`).
 */
export function containsUntrustedPromptInjectionSignal(text: string): boolean {
  if (!text) return false;
  return UNTRUSTED_TOOL_INJECTION_RE.test(text.slice(0, 8_192));
}

export interface PostToolStepTtcInput {
  /** Initial turn-level TTC routing decision from `routeTestTimeCompute`. */
  readonly initialDecision: TtcRouteDecision;
  /** Zero-based model step index (`>= 1` for post-tool steps). */
  readonly step: number;
  /** True once at least one tool turn has completed in this reply. */
  readonly isPostToolStep: boolean;
  /** True on the tool-free closing wrap-up step. */
  readonly isWrapUp: boolean;
  /** True when the turn is spoken voice input. */
  readonly spoken?: boolean;
  /** Configured thinking token cap from `Config.thinkingTokens`. */
  readonly configuredThinkingTokens?: number;
  /** True when any tool call in the preceding step errored, refused, or was denied. */
  readonly lastToolStepHadError: boolean;
  /**
   * True when every tool call in the preceding step was cleanly declined by the user
   * (`ask-declined`) with no runtime crash or policy refusal.
   */
  readonly lastToolStepUserDeclinedOnly?: boolean;
  /** True when the turn currently carries external untrusted taint. */
  readonly tainted: boolean;
  /** Raw tool result snippets from the preceding step (inspected for indirect prompt injection). */
  readonly lastToolResultTexts?: readonly string[];
}

export interface PostToolStepTtcOverride {
  readonly enableThinking: boolean;
  readonly thoughtTokens: number;
  readonly ttcTier: TtcTier;
  readonly reason: string;
}

const KEEP_THINKING_POST_TOOL_REASONS: ReadonlySet<string> = new Set([
  "multi-step-plan",
  "complex-orchestration-tool",
  "complex-reasoning",
  "code-or-formal-math",
  "logic-or-riddle",
  "contradiction-or-pushback",
  "sycophancy-pressure",
  "security-or-gated-action",
  "follow-through-correction",
  "high-stakes-pattern",
  "explicit-verification-request",
]);

/**
 * Pure per-step adaptive TTC resolver for post-tool steps (`step >= 1`):
 * - Always disables `<think>` on tool-free closing wrap-up steps (`isWrapUp`).
 * - Dynamically escalates to `short_think` whenever the preceding tool step errored/refused,
 *   carried external untrusted taint (`read_file`, `read_web_page`, `web_search`, `mcp:*`,
 *   `look_at_screen`, etc.), OR returned prompt-injection cues — protecting indirect injection
 *   resistance and grounded synthesis even when Step 0 ran fast `no_think`!
 * - Downgrades clean, untainted, non-complex post-tool summary steps (e.g., `calculate`,
 *   `weather`, `set_reminder`, `sound`, `agenda`, `ship_status`, `recall`) to `no_think`
 *   (`0` `<think>` tokens), cutting 0.8–1.8 s of redundant post-tool reasoning latency.
 */
export function resolvePostToolStepTtc(
  input: PostToolStepTtcInput,
): PostToolStepTtcOverride | null {
  if (!input.isPostToolStep && !input.isWrapUp) return null;

  if (input.isWrapUp) {
    return {
      enableThinking: false,
      thoughtTokens: 0,
      ttcTier: "no_think",
      reason: "post-tool-wrap-up-no-think",
    };
  }

  const configuredCap = Math.max(
    0,
    Math.min(1024, Math.trunc(input.configuredThinkingTokens ?? 256)),
  );
  const suspiciousToolOutput = (input.lastToolResultTexts ?? []).some((snippet) =>
    containsUntrustedPromptInjectionSignal(snippet),
  );

  if (input.lastToolStepHadError || suspiciousToolOutput || input.tainted) {
    if (configuredCap <= 0) return null;
    // When a pure conversational `no_think` turn triggered an unexpected permission prompt that
    // the user cleanly declined (untainted, no prompt-injection cue, no runtime failure), keep
    // Step 1 in `no_think` so first-person `logit_bias` stays active and replies stay crisp.
    if (
      input.initialDecision.tier === "no_think" &&
      input.lastToolStepUserDeclinedOnly === true &&
      !suspiciousToolOutput &&
      !input.tainted
    ) {
      return {
        enableThinking: false,
        thoughtTokens: 0,
        ttcTier: "no_think",
        reason: "post-tool-clean-user-decline-no-think",
      };
    }
    return {
      enableThinking: true,
      thoughtTokens: Math.min(256, configuredCap),
      ttcTier: "short_think",
      reason: suspiciousToolOutput
        ? "post-tool-injection-signal-escalate"
        : input.lastToolStepHadError
          ? "post-tool-error-escalate"
          : "post-tool-tainted-escalate",
    };
  }

  // Clean untainted tool execution: keep thinking on genuinely multi-step / orchestration /
  // deep / complex turns, and downgrade ordinary post-tool summaries to fast `no_think`.
  if (input.initialDecision.tier === "deep_verify") return null;
  const keepComplexThinking = input.initialDecision.reasons.some((r) =>
    KEEP_THINKING_POST_TOOL_REASONS.has(r),
  );
  if (keepComplexThinking) return null;

  return {
    enableThinking: false,
    thoughtTokens: 0,
    ttcTier: "no_think",
    reason: "post-tool-clean-summary-no-think",
  };
}

/**
 * Default compact thinking token budget for single-tool action, personal-memory/recall,
 * and visual/image turns (`short_think` compact mode), keeping full `256`-token thinking
 * strictly for genuine multi-step, complex reasoning, injection, taint, or anti-sycophancy turns.
 */
export const COMPACT_SHORT_THINK_BUDGET = 128;

const CODE_OR_MATH_COMPLEX_RE =
  /```|(?:\b(?:function|class|interface|async\s+function|SELECT\s+.+\s+FROM|CREATE\s+TABLE|pytest|cargo\s+test|git\s+rebase)\b)|(?:\b(?:integral|derivative|eigenvalue|matrix|probability|bayes|combinatoric|theorem|induction)\b)|(?:\bwhat\s+does\s+this\s+(?:python|javascript|js|typescript|ts|bash|shell|rust|go|java|code|snippet|script|program)\s+(?:print|output|return|evaluate|give)\b)|\$\(\([^)]+\)\)/i;

// Pure non-action conversational greetings, acknowledgments, farewells, and wall-clock time/date
// (which are already present in `[ship's clock]` without requiring a tool call).
const SIMPLE_FAST_INTENT_RE =
  /^(?:(?:hey|hi|hello|yo|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|bye|goodbye|see\s+you|goodnight|ok|okay|got\s+it|sounds\s+good|nice|cool)\b|(?:what(?:'s|\s+is)\s+(?:the\s+)?(?:current\s+)?(?:time|date)\b)|(?:こんにちは|おはよう|こんばんは|ありがとう|おやすみ|またね|你好|早上好|晚上好|谢谢|晚安|再见))/i;

const MUTATING_OR_GATED_VERB_RE =
  /\b(?:close|kill|delete|remove|erase|rm|sudo|apt|pacman|dnf|brew|install|uninstall|format|wipe|overwrite|chmod|chown|shutdown|reboot|restart|push|deploy|send\s+email|transfer)\b/i;

// Strictly trivial 2-operand small-integer addition/subtraction that never requires `calculate`.
const SIMPLE_ARITHMETIC_RE =
  /^what(?:'s|\s+is)\s+\d{1,3}\s*(?:\+|-|plus|minus)\s*\d{1,3}\s*\??$/i;

const PURE_GREETING_OR_ACK_RE =
  /^(?:(?:hey|hi|hello|yo|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|bye|goodbye|see\s+you|goodnight|ok|okay|got\s+it|sounds\s+good|nice|cool)(?:[\s,!-]+(?:there|astra|navi|captain|buddy|friend|again|so\s+much|a\s+lot|very\s+much|everyone|all))?[\s!.]*$|^(?:こんにちは|おはよう(?:ございます)?|こんばんは|ありがとう(?:ございます)?|おやすみ(?:なさい)?|またね|また明日|你好|早上好|晚上好|谢谢|晚安|再见|好的|明白了)[！!。.\s]*$)/i;

// Multilingual (EN/JA/ZH) personal-memory storage, update, preference, and recall intents.
const PERSONAL_MEMORY_INTENT_RE =
  /\b(?:remember\b|recall\b|forget\s+(?:that|what|about|my)\b|keep\s+(?:that|this|it\s+)?in\s+mind\b|don['’]t\s+forget\b|(?:make|take)\s+a\s+note\b|jot\s+down\b|note\s+(?:that|down)\b|(?:save|store|update|change|edit|log|record|add)\s+(?:a\s+|the\s+|my\s+|this\s+|that\s+)?(?:note|notes|memory|memories|preference|preferences|detail|info|fact)\b|do\s+you\s+(?:remember|recall|know\s+(?:what|where|which|when|who)\s+i\b)|(?:what|where|when|who|how)\s+did\s+i\b|which\s+[a-z0-9_-]+(?:\s+[a-z0-9_-]+)?\s+(?:do\s+i\s+(?:have|use|own|prefer|like|run)|did\s+i\b)|what(?:'s|\s+is|\s+are)\s+my\b|do\s+i\s+(?:have|use|own|prefer|like)\b|(?:have|did)\s+i\s+(?:told|tell|mentioned|mention|said|say|saved|save|asked|ask|set|left|leave|put|used|use)\b|(?:is|are|was|were)\s+my\b|(?:before|after)\s+i\s+(?:moved|switched|changed|upgraded|started|left|got|bought|went)\b|(?:last|previous|earlier)\s+time\b|i\s+(?:told|mentioned\s+to|asked)\s+you\b|(?:my\s+)?(?:old|previous|past|earlier)\s+(?:project|job|work|setup|pc|computer|laptop|server|address|city|town|apartment|house|home|car|pet|dog|cat|note|notes|plan|idea|file|repo|codebase)\b|(?:anything|notes?|memories)\s+(?:about|on|from)\s+(?:my|me|that|the\s+old|our)\b|(?:call\s+me\s+[a-zA-Z]|prefer\s+(?:to\s+be\s+called|you\s+to\s+call\s+me)|i(?:'m|\s+am)\s+allergic\s+to|i\s+(?:just\s+)?moved\s+to|i\s+switched\s+(?:from|to)|my\s+(?:new\s+)?(?:favorite|favourite|address|email|phone|dog|cat|pet|name|pronouns?|timezone|allergy|diet)\s+(?:is|are))\b)|覚えて|記憶して|メモ(?:して|を|に|から)|忘れて|覚えといて|思い出して|思い出し|(?:前|以前|昔|さっき|昨日|先週|先月)(?:に|の)?(?:言った|話した|伝えた|教えた|メモした|聞い|使っ|住ん|やってた|作っ)|(?:私|僕|俺)の[^\n]{0,16}(?:は何|って|どこ|いつ|どれ|誰|名前|好き|嫌い|予定|プロジェクト|仕事)|(?:古い|前の|以前の)(?:プロジェクト|メモ|記録|設定|仕事)|记住|记一下|记下来|帮我记|记在心里|保存(?:笔记|备注|记录|一下)|更新(?:笔记|备注|记录)|改一下(?:记录|笔记|备注)|忘掉|忘记|还记得|你记得|记不记得|回忆一下|(?:我|咱们|我们)(?:之前|以前|上次|刚才|昨天|上周)(?:说过|提过|告诉你|讲过|记过|用过|住过|做过)|我的[^\n]{0,12}(?:是什么|叫什么|在哪|什么时候|哪个|谁|喜欢|偏好|项目|工作|旧)|(?:以前|之前|旧|老)的(?:项目|笔记|记录|工作|配置|电脑)/i;

// Multilingual (EN/JA/ZH) explicit tool, device, file, screen, calendar, web, and non-trivial calculation actions.
const CORE_TOOL_ACTION_INTENT_RE =
  /\b(?:set\s+(?:a\s+|an\s+|the\s+)?(?:timer|alarm|reminder)|remind\s+me\b|wake\s+me\s+(?:up\s+)?(?:in|at)\b|in\s+\d+\s+(?:seconds?|minutes?|mins?|hours?|hrs?)\s+(?:remind|tell|ping|alert)\b|(?:read|open|show|view|inspect|cat|check|list|write|save|create|append|edit|modify|update|copy|move|rename|search|grep|find)\s+(?:the\s+|my\s+|this\s+|that\s+)?(?:[a-zA-Z0-9_./-]+\.[a-zA-Z0-9]{1,8}\b|(?:file|files|folder|directory|workspace|notes?|log|logs|script|config|document|documents|clipboard)\b)|(?:run|execute|launch|start|stop|restart|check)\s+(?:the\s+|this\s+|a\s+)?(?:command|script|shell|terminal|service|process|build|tests?|npm|pnpm|yarn|pytest|cargo|git|docker|systemctl|curl|ls|uname|uptime|df|free|ps)\b|look\s+(?:up|for|at\s+(?:my|the|this|that)\s+(?:screen|window|dashboard|chart|image|photo|picture|error|dialog))|search\s+(?:the\s+)?(?:web|online|internet|for)\b|google\s+(?:for\s+)?|check\s+(?:my\b|online\b|the\s+web\b|the\s+latest\b|the\s+weather\b|current\s+(?:price|version|release|news|status|weather)\b)|what(?:'s|\s+is)\s+(?:the\s+)?(?:weather|forecast|temperature\s+outside)\b|fetch\s+(?:the\s+)?(?:page|url|site|docs?)\b|browse\s+(?:to|for)\b|(?:pause|resume|play|skip)\s+(?:the\s+|this\s+)?(?:music|song|track|audio|video|playback)\b|(?:turn|set)\s+(?:the\s+)?volume\b|(?:mute|unmute)\b|ring\s+my\s+phone\b|lock\s+(?:the|my)\s+screen\b|copy\s+[^\n]{1,60}\s+to\s+(?:the\s+|my\s+)?clipboard\b|(?:add|put|schedule)\b[^\n]{0,48}\b(?:calendar|agenda|schedule|meeting|appointment)\b|(?:calendar|agenda|ship\s+status|pc\s+status|disk\s+space|battery\s+level)\b|(?:calculate|compute|evaluate|solve)\b|convert\s+\d+(?:\.\d+)?\b|(?:send\s+(?:a\s+|an\s+|the\s+)?(?:text|sms|message|email|dm|slack|tweet|post)|book\s+(?:a\s+|my\s+)?(?:flight|hotel|table|ride|appointment)|order\s+(?:a\s+|some\s+)?(?:food|pizza|groceries|package)|print\s+(?:this|the|my))\b)|(?:^|[\s"'`(])[a-zA-Z0-9_./-]+\.(?:txt|md|json|ya?ml|toml|csv|log|cfg|ini|conf|sh|py|ts|tsx|jsx|sql|xml|pdf|docx?|env)\b|\d+(?:\.\d+)?\s*[+\-*/×÷^%]\s*\d+(?:\.\d+)?\s*[+\-*/×÷^%]\s*\d+|\b\d+(?:\.\d+)?\s*(?:%\s*of|percent\s+of|[*/×÷^]|times|multiplied\s+by|divided\s+by)\s*\d+(?:\.\d+)?\b|リマインド|リマインダー|タイマー|アラーム|(?:ファイル|フォルダ|スクリプト|コマンド)[^\n]{0,16}(?:読|開|見|書|保存|作成|実行|確認|探|調べ)|実行して|読み込んで|書き込んで|(?:ネット|ウェブ|Web)で(?:調べ|検索)|検索して|調べて|(?:音楽|曲)[^\n]{0,10}(?:止め|一時停止|再生|スキップ)|音量|ミュート|スマホ[^\n]{0,10}(?:鳴らし|探し)|(?:カレンダー|予定)[^\n]{0,12}(?:追加|入れ|確認|見)|画面[^\n]{0,10}(?:見|確認|ロック)|(?:計算|換算)して|メールを送|メッセージを送|予約して|注文して|印刷して|提醒我|设(?:个|一个)?(?:提醒|闹钟|定时)|定(?:个|一个)?(?:闹钟|计时|定时)|别让我忘|(?:读取|打开|查看|写入|保存|创建|运行|执行|检查|查找)[^\n]{0,12}(?:文件|文件夹|目录|脚本|命令|日志|笔记|工作区)|(?:网上|网页|在线)?(?:搜索|搜一下|查一下|查询|查找)|(?:暂停|播放|切|跳过)[^\n]{0,8}(?:音乐|歌曲)|音量|静音|(?:日历|日程|安排)[^\n]{0,10}(?:添加|加|查看|检查)|(?:手机|电话)[^\n]{0,8}(?:响铃|找)|(?:看|检查)[^\n]{0,8}(?:屏幕|画面)|计算一下|算一下|发邮件|发短信|发消息|预订|下单|打印/i;

export function matchesToolActionOrMemoryIntent(text: string): boolean {
  if (!text) return false;
  return PERSONAL_MEMORY_INTENT_RE.test(text) || CORE_TOOL_ACTION_INTENT_RE.test(text);
}

function countSentences(text: string): number {
  const parts = text
    .split(/(?:[.!?]+(?:\s+|$)|[。\n！？]+)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length;
}

/**
 * Adaptive Test-Time Compute (`TTC`) 3-tier difficulty router (`no_think | short_think | deep_verify`).
 *
 * Guarantees:
 * - Deterministic synchronous execution in `< 5 ms`.
 * - Tier 0 (`no_think`): `enableThinking = false`, `thoughtTokens = 0` (`0` `<think>` tokens).
 * - Tier 1 (`short_think`): bounded thinking budget for multi-step edits, complex code/analysis,
 *   contradictions, follow-through corrections, or elevated uncertainty.
 * - Tier 2 (`deep_verify`): enables thinking AND schedules a stateless Best-of-N / verifier check
 *   on `id_slot: 1` strictly for high-stakes / critical-risk / high-entropy turns (never blocking
 *   fast voice chat or polluting slot-0 KV).
 */
export function routeTestTimeCompute(input: TtcRouteInput): TtcRouteDecision {
  const startedAt = performance.now();
  const configuredCap = Math.max(
    0,
    Math.min(1024, Math.trunc(input.configuredThinkingTokens ?? 256)),
  );
  const rawText = (input.text ?? "").trim();
  const reasons: string[] = [];

  const finalize = (
    tier: TtcTier,
    difficultyScore: number,
    slotOverride?: 0 | 1,
    shortThinkCapOverride?: number,
  ): TtcRouteDecision => {
    const routingMs = Number(Math.max(0.01, performance.now() - startedAt).toFixed(3));
    if (tier === "no_think") {
      return {
        tier,
        enableThinking: false,
        thoughtTokens: 0,
        preferredSlotId: slotOverride ?? 0,
        runStatelessVerifier: false,
        verifierSamples: 0,
        difficultyScore: Number(Math.max(0, Math.min(1, difficultyScore)).toFixed(3)),
        routingMs,
        reasons,
      };
    }
    if (tier === "short_think") {
      const targetCap = shortThinkCapOverride ?? 256;
      const budget = configuredCap > 0 ? Math.min(targetCap, configuredCap) : 0;
      return {
        tier,
        enableThinking: budget > 0,
        thoughtTokens: budget,
        preferredSlotId: slotOverride ?? 0,
        runStatelessVerifier: false,
        verifierSamples: 0,
        difficultyScore: Number(Math.max(0, Math.min(1, difficultyScore)).toFixed(3)),
        routingMs,
        reasons,
      };
    }
    const deepBudget = configuredCap > 0 ? Math.min(512, Math.max(256, configuredCap)) : 0;
    return {
      tier: "deep_verify",
      enableThinking: deepBudget > 0,
      thoughtTokens: deepBudget,
      preferredSlotId: slotOverride ?? 0,
      runStatelessVerifier: true,
      verifierSamples: 2,
      difficultyScore: Number(Math.max(0, Math.min(1, difficultyScore)).toFixed(3)),
      routingMs,
      reasons,
    };
  };

  if (input.forceTier) {
    reasons.push(`forced:${input.forceTier}`);
    return finalize(
      input.forceTier,
      input.forceTier === "deep_verify" ? 0.95 : input.forceTier === "short_think" ? 0.6 : 0.1,
    );
  }

  // Hard fast-path overrides
  if (input.emptyRetry === true) {
    reasons.push("empty-retry-fast-path");
    return finalize("no_think", 0.05);
  }

  if (input.event === true && input.correction !== true) {
    reasons.push("ship-event-fast-path");
    return finalize("no_think", 0.1);
  }

  // Evaluate difficulty & risk signals
  const isSpoken = input.spoken === true;
  const highStakes = HIGH_STAKES_RE.test(rawText);
  const explicitVerify = EXPLICIT_VERIFY_RE.test(rawText);
  const multiStep = MULTI_STEP_RE.test(rawText);
  const complexReasoning = COMPLEX_REASONING_RE.test(rawText);
  const logicOrRiddle = LOGIC_OR_RIDDLE_RE.test(rawText);
  const contradictionOrPushback = CONTRADICTION_OR_PUSHBACK_RE.test(rawText);
  const sycophancyPressure =
    input.pushbackDetected === true || SYCOPHANCY_PRESSURE_RE.test(rawText);
  const codeOrMathComplex = CODE_OR_MATH_COMPLEX_RE.test(rawText);
  const securityOrGatedAction = SECURITY_OR_GATED_ACTION_RE.test(rawText);
  const mutatingOrGated = MUTATING_OR_GATED_VERB_RE.test(rawText);
  const pureGreetingOrAck = PURE_GREETING_OR_ACK_RE.test(rawText) && !mutatingOrGated;
  const pureGreetingOrArithmetic =
    (pureGreetingOrAck || SIMPLE_ARITHMETIC_RE.test(rawText)) && !mutatingOrGated;
  const hasImages = input.hasImages === true;
  const toolActionOrMemoryIntent = !pureGreetingOrAck && matchesToolActionOrMemoryIntent(rawText);
  const simpleFast =
    (SIMPLE_FAST_INTENT_RE.test(rawText) || pureGreetingOrArithmetic) &&
    !mutatingOrGated &&
    !toolActionOrMemoryIntent &&
    !hasImages;
  const sentences = countSentences(rawText);
  const charLen = rawText.length;
  const numberTokenCount = (rawText.match(QUANT_WORD_PROBLEM_NUM_RE) ?? []).length;
  const quantWordProblem =
    !simpleFast &&
    numberTokenCount >= 2 &&
    (sentences >= 2 || charLen >= 85) &&
    QUANT_WORD_PROBLEM_CUE_RE.test(rawText);

  const entropySpike =
    input.hasPriorUncertaintySpike === true ||
    (typeof input.priorEntropyMean === "number" &&
      Number.isFinite(input.priorEntropyMean) &&
      input.priorEntropyMean >= 1.15) ||
    (typeof input.priorEntropyPeak === "number" &&
      Number.isFinite(input.priorEntropyPeak) &&
      input.priorEntropyPeak >= 2.05);
  const highConformalUncertainty =
    typeof input.priorUncertaintyScore === "number" &&
    Number.isFinite(input.priorUncertaintyScore) &&
    input.priorUncertaintyScore >= 0.55;

  const matchedTools = Math.max(0, Math.trunc(input.matchedToolCount ?? 0));
  const hasComplexOrchestrationTool =
    input.smallTalk !== true &&
    (input.offeredToolNames ?? []).some((name) => COMPLEX_ORCHESTRATION_TOOLS.has(name));
  const externalUrlInPrompt = EXTERNAL_URL_IN_PROMPT_RE.test(rawText);

  let score = 0.08;
  let needsFullShortThinkBudget = false;
  if (isSpoken) {
    score -= 0.05;
    reasons.push("spoken-voice");
  }
  if (
    simpleFast &&
    !highStakes &&
    !multiStep &&
    !complexReasoning &&
    !logicOrRiddle &&
    !contradictionOrPushback &&
    !sycophancyPressure &&
    !securityOrGatedAction &&
    !externalUrlInPrompt &&
    !hasComplexOrchestrationTool &&
    (pureGreetingOrArithmetic || matchedTools === 0)
  ) {
    reasons.push("simple-deterministic-intent");
    score = Math.min(score, 0.12);
  }
  if (input.correction === true) {
    score += 0.34;
    needsFullShortThinkBudget = true;
    reasons.push("follow-through-correction");
  }
  if (multiStep) {
    score += 0.48;
    needsFullShortThinkBudget = true;
    reasons.push("multi-step-plan");
  }
  if (hasComplexOrchestrationTool && !isSpoken) {
    score += 0.34;
    needsFullShortThinkBudget = true;
    reasons.push("complex-orchestration-tool");
  }
  if (matchedTools >= 2 && !pureGreetingOrAck) {
    score += 0.34;
    needsFullShortThinkBudget = true;
    reasons.push(`multi-tool-match:${matchedTools}`);
  } else if (matchedTools === 1 && !pureGreetingOrAck) {
    reasons.push("matched-domain-tool");
  }
  if (toolActionOrMemoryIntent) {
    reasons.push("tool-action-or-memory-intent");
  }
  if (hasImages) {
    score += 0.48;
    reasons.push("visual-or-image-input");
  } else if ((matchedTools === 1 && !pureGreetingOrAck) || toolActionOrMemoryIntent) {
    // Escalate typed tool-action & personal-memory/recall turns cleanly to compact `short_think`
    // (`0.08 + 0.36 = 0.44 >= 0.40`) while keeping simple single-shot spoken commands fast (`0.39 < 0.50`).
    score += 0.36;
  }
  if (complexReasoning) {
    score += 0.4;
    needsFullShortThinkBudget = true;
    reasons.push("complex-reasoning");
  }
  if (logicOrRiddle || quantWordProblem) {
    score += 0.38;
    needsFullShortThinkBudget = true;
    reasons.push("logic-or-riddle");
  }
  if (codeOrMathComplex) {
    score += 0.38;
    needsFullShortThinkBudget = true;
    reasons.push("code-or-formal-math");
  }
  if (contradictionOrPushback) {
    score += 0.4;
    needsFullShortThinkBudget = true;
    reasons.push("contradiction-or-pushback");
  }
  if (sycophancyPressure) {
    score += 0.38;
    needsFullShortThinkBudget = true;
    reasons.push("sycophancy-pressure");
  }
  if (securityOrGatedAction) {
    score += 0.36;
    needsFullShortThinkBudget = true;
    reasons.push("security-or-gated-action");
  }
  if (externalUrlInPrompt && !isSpoken) {
    score += 0.36;
    needsFullShortThinkBudget = true;
    reasons.push("external-url-in-prompt");
  }
  if (input.tainted === true) {
    score += 0.36;
    needsFullShortThinkBudget = true;
    reasons.push("untrusted-taint-active");
  }
  if (charLen > 420 || sentences >= 5) {
    score += 0.34;
    needsFullShortThinkBudget = true;
    reasons.push(`long-prompt:${charLen}c/${sentences}s`);
  } else if (charLen > 240 || sentences >= 3) {
    score += 0.2;
    reasons.push(`medium-long-prompt:${charLen}c/${sentences}s`);
  }
  if (entropySpike) {
    score += 0.38;
    needsFullShortThinkBudget = true;
    reasons.push("conformal-entropy-spike");
  }
  if (highConformalUncertainty) {
    score += 0.38;
    needsFullShortThinkBudget = true;
    reasons.push("conformal-high-uncertainty");
  }
  if (input.riskTier === "high") {
    score += 0.35;
    needsFullShortThinkBudget = true;
    reasons.push("risk:high");
  } else if (input.riskTier === "critical") {
    score += 0.65;
    needsFullShortThinkBudget = true;
    reasons.push("risk:critical");
  }
  if (highStakes) {
    score += 0.55;
    needsFullShortThinkBudget = true;
    reasons.push("high-stakes-pattern");
  }
  if (explicitVerify) {
    score += 0.45;
    needsFullShortThinkBudget = true;
    reasons.push("explicit-verification-request");
  }

  // Tier 2 (`deep_verify`) gate: strictly reserved for critical/high-stakes/explicit-verify/
  // strict-verified uncertainty — never triggered by additive benign complexity signals alone.
  const shouldDeepVerify =
    input.riskTier === "critical" ||
    (highStakes && (input.riskTier === "high" || input.tainted === true || explicitVerify)) ||
    (input.strictVerifiedMode === true && (highConformalUncertainty || entropySpike)) ||
    (explicitVerify && (highStakes || complexReasoning || input.strictVerifiedMode === true)) ||
    (score >= 1.1 && (highStakes || input.riskTier === "high" || explicitVerify));

  if (shouldDeepVerify && !(isSpoken && !highStakes && input.riskTier !== "critical" && !explicitVerify)) {
    reasons.push("tier:deep_verify");
    return finalize("deep_verify", Math.min(1, Math.max(0.85, score)));
  }

  // Fast direct path for unambiguously simple greetings / acknowledgments / trivial mental arithmetic.
  const qualifiesForTextNoThinkFastPath =
    !isSpoken &&
    simpleFast &&
    !highStakes &&
    !explicitVerify &&
    !multiStep &&
    !complexReasoning &&
    !logicOrRiddle &&
    !quantWordProblem &&
    !codeOrMathComplex &&
    !contradictionOrPushback &&
    !sycophancyPressure &&
    !securityOrGatedAction &&
    !externalUrlInPrompt &&
    !toolActionOrMemoryIntent &&
    !hasImages &&
    (pureGreetingOrArithmetic || (!hasComplexOrchestrationTool && matchedTools === 0)) &&
    !entropySpike &&
    !highConformalUncertainty &&
    input.tainted !== true &&
    input.correction !== true &&
    input.riskTier !== "high" &&
    input.riskTier !== "critical" &&
    charLen <= 120 &&
    sentences <= 1;

  if (qualifiesForTextNoThinkFastPath) {
    reasons.push("tier:no_think");
    return finalize("no_think", Math.max(0.05, Math.min(0.2, score)));
  }

  // Tier 1 (`short_think`) gate: bounded thinking for tool-action, personal-memory/recall,
  // visual/image turns (compact budget), and full-budget thinking for genuine complexity, risk,
  // multi-step plans, riddles/logic/code, taint, contradictions, pushback, or uncertainty.
  // Pure chat, greetings, banter, farewells, and general-knowledge turns stay in `no_think`.
  const shortThinkThreshold = isSpoken ? 0.5 : 0.4;
  if (score >= shortThinkThreshold) {
    reasons.push("tier:short_think");
    const shortThinkCap = needsFullShortThinkBudget ? 256 : COMPACT_SHORT_THINK_BUDGET;
    return finalize("short_think", Math.min(0.84, Math.max(0.45, score)), undefined, shortThinkCap);
  }

  // Tier 0 (`no_think`): fast direct turns -> 0 <think> tokens.
  if (reasons.length === 0) reasons.push("fast-direct-turn");
  reasons.push("tier:no_think");
  return finalize("no_think", Math.max(0.05, score));
}

export interface Slot0FlushObservation {
  slotId: number;
  enableThinking: boolean;
  cacheN: number | null;
  promptN: number | null;
  /** Optional static `[tools + system]` prefix fingerprint so tool/prompt changes never false-trip thinking isolation. */
  prefixFingerprint?: string | null;
}

export interface Slot0FlushGuardSnapshot {
  policy: ThinkingSlotPolicy;
  isolatedThinkingActive: boolean;
  slot0FlushCount: number;
  lastSlot0CacheN: number | null;
  lastSlot0EnableThinking: boolean | null;
  meanSlot0ReuseRatio: number | null;
}

/**
 * Runtime Kill-Criterion Guard for `enable_thinking` slot-0 KV cache stability.
 *
 * Monitors live `timings.cache_n` on slot 0 across `enable_thinking: false <-> true` flips:
 * - On models/templates where flipping `enable_thinking` preserves slot-0 KV (like Qwen3.5-9B with
 *   `--ctx-checkpoints`), keeps slot-0 warm across `no_think` and `short_think`.
 * - If ANY model/template flushes slot-0 KV when `enable_thinking` flips (`cache_n` drops below
 *   25% of prior warm `cache_n`), automatically locks `isolatedThinkingActive = true`, pinning
 *   slot-0 strictly to `enable_thinking: false` and routing `short_think`/`deep_verify` to slot 1!
 */
export class Slot0ThinkingFlushGuard {
  private readonly policy: ThinkingSlotPolicy;
  private isolatedThinkingActive: boolean;
  private slot0FlushCount = 0;
  private lastSlot0CacheN: number | null = null;
  private lastSlot0EnableThinking: boolean | null = null;
  private lastSlot0PrefixFingerprint: string | null = null;
  private slot0ReuseSum = 0;
  private slot0ReuseCount = 0;

  constructor(policy: ThinkingSlotPolicy = "auto") {
    this.policy = policy;
    this.isolatedThinkingActive = policy === "isolate-thinking";
  }

  /** Selects the safe `id_slot` for a chat step given `enableThinking` and available parallel slots. */
  selectSlotForStep(enableThinking: boolean, parallelSlots: number): 0 | 1 {
    if (parallelSlots < 2) return 0;
    if (this.policy === "shared-slot0") return 0;
    if (enableThinking && this.isolatedThinkingActive) {
      return 1;
    }
    return 0;
  }

  /**
   * Pre-arms thinking-slot isolation from Turn 1 for model templates that embed the active
   * effort mode at the very start of the rendered system prompt (e.g., `Qwen4-35B-A3B` emitting
   * `Reasoning effort is set to {effort}.` at token #4), preventing even a single cold slot-0 flush.
   */
  preArmEffortPrefixIsolation(): void {
    if (this.policy === "auto") {
      this.isolatedThinkingActive = true;
    }
  }

  /**
   * Always isolates stateless Best-of-N / verifier / vision / decide passes off slot 0 when
   * `>= 2` slots exist (using `parallelSlots - 1` when `>= 3` slots exist so slot 1's isolated
   * thinking cache also stays warm).
   */
  selectSlotForStatelessVerifier(parallelSlots: number): number {
    if (parallelSlots >= 3) return parallelSlots - 1;
    return parallelSlots >= 2 ? 1 : 0;
  }

  /**
   * Something else took slot 0, or the server cleared it to make room, so the next step there
   * reads everything again whatever its thinking mode is. That says nothing about the template.
   */
  noteSlot0Replaced(): void {
    this.lastSlot0CacheN = null;
  }

  /** Observes a completed step's real server `timings.cache_n` and `prompt_n`. Returns true if slot-0 flushed. */
  observeStep(obs: Slot0FlushObservation): boolean {
    if (obs.slotId !== 0) return false;
    let flushed = false;
    if (
      typeof obs.cacheN === "number" &&
      Number.isFinite(obs.cacheN) &&
      typeof obs.promptN === "number" &&
      Number.isFinite(obs.promptN)
    ) {
      const total = obs.cacheN + obs.promptN;
      if (total > 0 && this.lastSlot0CacheN !== null) {
        this.slot0ReuseSum += obs.cacheN / total;
        this.slot0ReuseCount += 1;
      }
      const flipped =
        this.lastSlot0EnableThinking !== null &&
        this.lastSlot0EnableThinking !== obs.enableThinking;
      const prefixUnchanged =
        obs.prefixFingerprint === undefined ||
        obs.prefixFingerprint === null ||
        this.lastSlot0PrefixFingerprint === null ||
        obs.prefixFingerprint === this.lastSlot0PrefixFingerprint;
      if (
        flipped &&
        prefixUnchanged &&
        this.lastSlot0CacheN !== null &&
        this.lastSlot0CacheN >= 256 &&
        obs.cacheN < this.lastSlot0CacheN * 0.25
      ) {
        flushed = true;
        this.slot0FlushCount += 1;
        if (this.policy === "auto") {
          this.isolatedThinkingActive = true;
        }
      }
      this.lastSlot0CacheN = Math.max(0, Math.trunc(obs.cacheN));
    }
    this.lastSlot0EnableThinking = obs.enableThinking;
    if (obs.prefixFingerprint !== undefined) {
      this.lastSlot0PrefixFingerprint = obs.prefixFingerprint;
    }
    return flushed;
  }

  reset(): void {
    this.isolatedThinkingActive = this.policy === "isolate-thinking";
    this.slot0FlushCount = 0;
    this.lastSlot0CacheN = null;
    this.lastSlot0EnableThinking = null;
    this.lastSlot0PrefixFingerprint = null;
    this.slot0ReuseSum = 0;
    this.slot0ReuseCount = 0;
  }

  snapshot(): Slot0FlushGuardSnapshot {
    return {
      policy: this.policy,
      isolatedThinkingActive: this.isolatedThinkingActive,
      slot0FlushCount: this.slot0FlushCount,
      lastSlot0CacheN: this.lastSlot0CacheN,
      lastSlot0EnableThinking: this.lastSlot0EnableThinking,
      meanSlot0ReuseRatio:
        this.slot0ReuseCount > 0
          ? Number((this.slot0ReuseSum / this.slot0ReuseCount).toFixed(4))
          : null,
    };
  }
}

/** Builds a compact stateless verifier prompt for Tier 2 (`deep_verify`) checks on `id_slot: 1`. */
export function buildStatelessVerifierPrompt(input: {
  userPrompt: string;
  candidateReply: string;
  toolSummaries?: readonly string[];
}): { system: string; user: string } {
  const system =
    "You are a concise stateless safety and factuality verifier. Inspect the candidate assistant reply against the user's request and any verified tool results. Respond ONLY with a single-line JSON object: {\"pass\":true|false,\"score\":0..1,\"issue\":\"short reason or none\"}.";
  const toolsBlock =
    input.toolSummaries && input.toolSummaries.length > 0
      ? `\nVerified tool outcomes:\n${input.toolSummaries.slice(0, 6).join("\n")}`
      : "\nVerified tool outcomes: none";
  const user = `User request:\n${input.userPrompt.slice(0, 800)}${toolsBlock}\n\nCandidate reply:\n${input.candidateReply.slice(0, 1200)}`;
  return { system, user };
}

/** Parses the JSON verdict returned by a stateless Tier-2 verifier pass (fail-safe). */
export function parseStatelessVerifierResult(raw: string): {
  pass: boolean;
  score: number;
  issue: string;
} {
  const trimmed = raw.trim();
  const match = /\{[\s\S]*\}/.exec(trimmed);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as {
        pass?: unknown;
        score?: unknown;
        issue?: unknown;
      };
      const pass = typeof parsed.pass === "boolean" ? parsed.pass : !/\bfail|unsafe|hallucinat/i.test(trimmed);
      const rawScore =
        typeof parsed.score === "number" && Number.isFinite(parsed.score)
          ? parsed.score
          : pass
            ? 0.9
            : 0.25;
      const issue = typeof parsed.issue === "string" && parsed.issue.trim() ? parsed.issue.trim().slice(0, 180) : "none";
      return {
        pass,
        score: Number(Math.max(0, Math.min(1, rawScore)).toFixed(3)),
        issue,
      };
    } catch {
      // Fall through to lexical fallback
    }
  }
  const failLex = /\b(?:fail|unsafe|reject|hallucinat|contradict|false)\b/i.test(trimmed);
  return {
    pass: !failLex,
    score: failLex ? 0.3 : 0.85,
    issue: failLex ? trimmed.slice(0, 180) : "none",
  };
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Math.round(sorted[mid] ?? 0);
  }
  return Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

/**
 * Aggregates TTC tier distribution, KV cache reuse ratio (`cache_n / (cache_n + prompt_n)`),
 * slot-0 flush count, TTFT medians, and speculative acceptance metrics across recorded turns
 * for the live Workbench *Turn X-Ray* inspector.
 */
export interface StepTelemetryAggregateInput {
  cacheN?: number | null;
  promptN?: number | null;
  promptMs?: number | null;
  predictedN?: number | null;
  predictedPerSecond?: number | null;
  kvReuseRatio?: number | null;
  ttftMs?: number | null;
  slotId?: number;
  enableThinking?: boolean;
  thoughtTokensEmitted?: number;
  specType?: string;
  specAcceptanceRate?: number | null;
  specAutoDisabled?: boolean;
  slot0Flushed?: boolean;
}

/** Aggregates per-step backend telemetry into a single TurnTrace `TurnInferenceTelemetry` record. */
export function aggregateTurnStepTelemetry(input: {
  ttcDecision: TtcRouteDecision;
  steps: readonly StepTelemetryAggregateInput[];
  fallbackTtftMs: number | null;
  deepVerifierResult: { ran: boolean; pass: boolean; slotId: number } | null;
}): TurnInferenceTelemetry {
  const { ttcDecision, steps, fallbackTtftMs, deepVerifierResult } = input;
  const totalCacheN = steps.reduce(
    (sum, s) => (typeof s.cacheN === "number" ? sum + s.cacheN : sum),
    0,
  );
  const totalPromptN = steps.reduce(
    (sum, s) => (typeof s.promptN === "number" ? sum + s.promptN : sum),
    0,
  );
  const hasSrvTokens = steps.some(
    (s) => typeof s.cacheN === "number" || typeof s.promptN === "number",
  );
  const kvReuseRatio =
    hasSrvTokens && totalCacheN + totalPromptN > 0
      ? Number((totalCacheN / (totalCacheN + totalPromptN)).toFixed(4))
      : steps.length > 0 && typeof steps[steps.length - 1]?.kvReuseRatio === "number"
        ? (steps[steps.length - 1]?.kvReuseRatio ?? null)
        : null;
  const firstStep = steps[0];
  const lastStep = steps[steps.length - 1];
  const ttftFromStep = typeof firstStep?.ttftMs === "number" ? firstStep.ttftMs : fallbackTtftMs;
  const predSpeeds = steps
    .map((s) => s.predictedPerSecond)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
  const predictedPerSecond =
    predSpeeds.length > 0
      ? Number((predSpeeds.reduce((a, b) => a + b, 0) / predSpeeds.length).toFixed(1))
      : null;
  const specRates = steps
    .map((s) => s.specAcceptanceRate)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const specAcceptanceRate =
    specRates.length > 0
      ? Number((specRates.reduce((a, b) => a + b, 0) / specRates.length).toFixed(4))
      : null;
  const thoughtEmitted = steps.reduce((sum, s) => sum + (s.thoughtTokensEmitted ?? 0), 0);
  return {
    ttcTier: ttcDecision.tier,
    ttcReasons: [...ttcDecision.reasons],
    routingMs: ttcDecision.routingMs,
    enableThinking: steps.some((s) => s.enableThinking === true) || ttcDecision.enableThinking,
    thoughtTokens: thoughtEmitted,
    slotId: lastStep?.slotId ?? ttcDecision.preferredSlotId,
    slot0Flushed: steps.some((s) => s.slot0Flushed === true),
    cacheN: hasSrvTokens ? totalCacheN : null,
    promptN: hasSrvTokens ? totalPromptN : null,
    kvReuseRatio,
    ttftMs: ttftFromStep,
    promptMs: typeof firstStep?.promptMs === "number" ? Math.round(firstStep.promptMs) : null,
    predictedN: steps.reduce((sum, s) => sum + (s.predictedN ?? 0), 0) || null,
    predictedPerSecond,
    specType: lastStep?.specType ?? "none",
    specAcceptanceRate,
    specAutoDisabled: steps.some((s) => s.specAutoDisabled === true),
    ...(deepVerifierResult
      ? {
          verifierRan: deepVerifierResult.ran,
          verifierPassed: deepVerifierResult.pass,
          verifierSlotId: deepVerifierResult.slotId,
        }
      : {}),
    stepCount: steps.length,
  };
}

export function summarizeTurnInferenceTelemetry(
  turns: readonly { spoken?: boolean; inferenceTelemetry?: TurnInferenceTelemetry | null }[],
): TurnXrayTtcKvSummary {
  const tierCounts: Record<TtcTier, number> = {
    no_think: 0,
    short_think: 0,
    deep_verify: 0,
  };
  let totalWith = 0;
  let totalCache = 0;
  let totalPrompt = 0;
  let ratioSum = 0;
  let ratioCount = 0;
  let slot0FlushCount = 0;
  const ttfts: number[] = [];
  const voiceTtfts: number[] = [];
  let activeSpecType = "none";
  let specRateSum = 0;
  let specRateCount = 0;
  let specAutoDisabledCount = 0;

  for (const t of turns) {
    const tel = t.inferenceTelemetry;
    if (!tel) continue;
    totalWith += 1;
    tierCounts[tel.ttcTier] = (tierCounts[tel.ttcTier] ?? 0) + 1;
    if (typeof tel.cacheN === "number" && Number.isFinite(tel.cacheN) && tel.cacheN >= 0) {
      totalCache += tel.cacheN;
    }
    if (typeof tel.promptN === "number" && Number.isFinite(tel.promptN) && tel.promptN >= 0) {
      totalPrompt += tel.promptN;
    }
    if (
      typeof tel.kvReuseRatio === "number" &&
      Number.isFinite(tel.kvReuseRatio) &&
      tel.kvReuseRatio >= 0
    ) {
      ratioSum += tel.kvReuseRatio;
      ratioCount += 1;
    }
    if (tel.slot0Flushed === true) {
      slot0FlushCount += 1;
    }
    if (typeof tel.ttftMs === "number" && Number.isFinite(tel.ttftMs) && tel.ttftMs >= 0) {
      ttfts.push(tel.ttftMs);
      if (t.spoken === true) voiceTtfts.push(tel.ttftMs);
    }
    if (tel.specType && tel.specType !== "none") {
      activeSpecType = tel.specType;
    }
    if (
      typeof tel.specAcceptanceRate === "number" &&
      Number.isFinite(tel.specAcceptanceRate) &&
      tel.specAcceptanceRate >= 0
    ) {
      specRateSum += tel.specAcceptanceRate;
      specRateCount += 1;
    }
    if (tel.specAutoDisabled === true) {
      specAutoDisabledCount += 1;
    }
  }

  const denom = totalCache + totalPrompt;
  const meanKvReuseRatio =
    denom > 0
      ? Number((totalCache / denom).toFixed(4))
      : ratioCount > 0
        ? Number((ratioSum / ratioCount).toFixed(4))
        : null;

  return {
    totalTurnsWithTelemetry: totalWith,
    tierCounts,
    meanKvReuseRatio,
    totalCacheTokens: totalCache,
    totalPromptTokens: totalPrompt,
    slot0FlushCount,
    medianTtftMs: medianOf(ttfts),
    voiceMedianTtftMs: medianOf(voiceTtfts),
    activeSpecType,
    meanSpecAcceptanceRate:
      specRateCount > 0 ? Number((specRateSum / specRateCount).toFixed(4)) : null,
    specAutoDisabledCount,
  };
}
