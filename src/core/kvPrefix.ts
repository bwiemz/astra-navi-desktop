import { createHash } from "node:crypto";
import type { FoldableWireMessage } from "./contextFolding.ts";

/**
 * Manus-Style Deterministic Static KV Prefix Preservation (`H1.3a`).
 *
 * Tool definitions are canonically ordered (core tools first, recursive sorted JSON schema keys)
 * and maintained in a monotonic append-only session table, while volatile
 * timestamps/clock/runtime-state lines are relocated out of the static `system` prefix to the
 * dynamic tail without altering `buildSystemPrompt()` defaults.
 */

export interface KvToolSpecLike {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

/**
 * Fixed canonical priority ordering for core tools so slot KV prefix never churns across turns.
 * Matches `CORE_TOOLS` (`toolRouter.ts`) 1-to-1 first, followed by frequent optional built-ins.
 */
const CANONICAL_CORE_TOOL_ORDER: readonly string[] = [
  "remember",
  "recall",
  "calculate",
  "web_search",
  "read_web_page",
  "run_command",
  "read_file",
  "write_file",
  "set_reminder",
  "find_files",
  "ship_status",
];

const ALWAYS_CORE_TOOL_COUNT = 9;
const CORE_ORDER_INDEX = new Map<string, number>(
  CANONICAL_CORE_TOOL_ORDER.map((name, idx) => [name, idx]),
);

/** Sub-day per-step/per-turn volatile lines (always relocated out of `messages[0]`). */
const SUB_DAY_VOLATILE_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*(?:Current (?:time|date|timestamp)|Timestamp|Now|Clock|Active window|Foreground window|Turn budget|Active reminders?|Transient reminder)\s*:\s*.*$/i,
  /^\s*\[(?:clock|ship's clock|now|timestamp|turn_state|runtime_state|ephemeral|active_window|screen_state|on screen|shared ground|rapport|tone|context pulse|turn budget)\b[^\]]*\].*$/i,
];

/** Daily date/day-counter lines (constant all day; kept in `messages[0]` on Turn 1 unless midnight rollover or opt-in). */
const DAILY_VOLATILE_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*-\s*Today is \d{4}-\d{2}-\d{2}\s*$/i,
  /^\s*-\s*This is day \d+ since you came aboard\b.*$/i,
];

/**
 * All volatile system prompt line patterns (sub-day + daily) used by `splitStaticSystemPrefix`.
 */
const VOLATILE_SYSTEM_LINE_PATTERNS: readonly RegExp[] = [
  ...DAILY_VOLATILE_LINE_PATTERNS,
  ...SUB_DAY_VOLATILE_LINE_PATTERNS,
];

/** Recursively sorts object keys for byte-identical deterministic JSON serialization. */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      const val = rec[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeJsonValue(val);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministically sorts and canonicalizes OpenAI/llama-server tool definitions so identical
 * tool sets ALWAYS serialize to the exact same bytes across turns and restarts.
 */
export function canonicalizeToolSchemasForKvPrefix<T extends KvToolSpecLike>(
  tools: readonly T[],
): T[] {
  if (tools.length === 0) return [];
  const deduped = new Map<string, T>();
  for (const tool of tools) {
    const name = tool.function?.name ?? "";
    if (!name) continue;
    const normalized = {
      type: "function",
      function: {
        name,
        description: tool.function.description ?? "",
        parameters: canonicalizeJsonValue(
          tool.function.parameters ?? { type: "object", properties: {} },
        ) as Record<string, unknown>,
      },
    } as T;
    deduped.set(name, normalized);
  }
  return [...deduped.values()].sort((a, b) => {
    const idxA = CORE_ORDER_INDEX.get(a.function.name);
    const idxB = CORE_ORDER_INDEX.get(b.function.name);
    if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
    if (idxA !== undefined) return -1;
    if (idxB !== undefined) return 1;
    return a.function.name.localeCompare(b.function.name);
  });
}

export interface StaticSystemSplit {
  readonly staticPrefix: string;
  readonly dynamicTail: string;
  readonly relocatedLines: readonly string[];
}

/**
 * Splits a system prompt into an immutable cache-stable `staticPrefix` and a `dynamicTail`
 * holding volatile date/clock/timestamp/runtime-state lines.
 *
 * When a prompt contains zero volatile lines, `staticPrefix === systemPrompt` verbatim and
 * `dynamicTail === ""`.
 */
export function splitStaticSystemPrefix(
  systemPrompt: string,
  options?: { includeDailyLines?: boolean },
): StaticSystemSplit {
  if (!systemPrompt) {
    return { staticPrefix: "", dynamicTail: "", relocatedLines: [] };
  }
  const patterns =
    options?.includeDailyLines === false
      ? SUB_DAY_VOLATILE_LINE_PATTERNS
      : VOLATILE_SYSTEM_LINE_PATTERNS;
  const lines = systemPrompt.split("\n");
  const staticLines: string[] = [];
  const relocatedLines: string[] = [];

  for (const line of lines) {
    if (patterns.some((re) => re.test(line))) {
      relocatedLines.push(line.trim());
    } else {
      staticLines.push(line);
    }
  }

  if (relocatedLines.length === 0) {
    return {
      staticPrefix: systemPrompt,
      dynamicTail: "",
      relocatedLines: [],
    };
  }

  const staticPrefix = staticLines.join("\n").replace(/(?<!\n)\n+$/, "");
  const dynamicTail = `[Session context] ${relocatedLines.join(" | ")}`;
  return {
    staticPrefix,
    dynamicTail,
    relocatedLines,
  };
}

export interface KvPrefixMetrics {
  readonly totalSteps: number;
  readonly staticPrefixHits: number;
  readonly staticPrefixMisses: number;
  readonly staticPrefixHitRate: number;
  readonly estimatedKvReuseRatio: number;
  readonly monotonicToolCount: number;
  readonly dynamicLinesRelocated: number;
  readonly lastPrefixFingerprint: string | null;
  readonly invalidationReasons: readonly string[];
}

export interface StabilizeWireRequestInput<
  TMsg extends FoldableWireMessage = FoldableWireMessage,
  TTool extends KvToolSpecLike = KvToolSpecLike,
> {
  messages: readonly TMsg[];
  tools: readonly TTool[];
  allowTools: boolean;
  /**
   * When true, recursively sorts tool schema JSON keys and applies `CANONICAL_CORE_TOOL_ORDER`.
   * Defaults to `false` so default wire requests preserve exact original registry order and
   * JSON Schema key order (`type`, `properties`, `required`) while still maintaining append-only
   * tool ordering across turns within a session (never mutating Turn 1's tool order on Turn 2+).
   */
  canonicalizeToolSchemas?: boolean;
  /**
   * When true, eagerly relocates daily date/day-counter lines (`Today is YYYY-MM-DD`,
   * `This is day N...`) out of `messages[0]` even on Turn 1. Defaults to `false` so Turn 0
   * stays 100% byte-identical to `buildSystemPrompt()` (zero user-turn `[Session context]`
   * distraction) while sub-day timestamps and mid-session midnight date rollovers are still
   * automatically relocated without invalidating Turn 1's frozen KV prefix.
   */
  relocateDailyDateLines?: boolean;
  /**
   * When true, retains previously offered session tool schemas in the append-only table even
   * when omitted from `tools` (for callers applying decode-time GBNF/logit masking, reported in
   * `maskedOutToolNames`). Defaults to `false` so security/routing tool removals take effect
   * immediately while still preserving stable append-only ordering for all currently offered tools.
   */
  monotonicAppendOnly?: boolean;
  /**
   * When true and `allowTools === false`, preserves the monotonic `tools` array with
   * `toolChoice: "none"` so the server's KV prefix is not invalidated on wrap-up turns.
   * Defaults to `false` to remain 100% compatible with providers/tests expecting omitted tools.
   */
  preserveToolsOnWrapUp?: boolean;
}

export interface StabilizeWireRequestOutput<
  TMsg extends FoldableWireMessage = FoldableWireMessage,
  TTool extends KvToolSpecLike = KvToolSpecLike,
> {
  readonly messages: TMsg[];
  readonly tools: TTool[];
  readonly maskedOutToolNames: readonly string[];
  readonly toolChoice?: "none";
  readonly prefixFingerprint: string;
  readonly staticPrefixHit: boolean;
  readonly stepReuseRatio: number;
  readonly relocatedDynamicLines: number;
}

function longestCommonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

/**
 * Per-session Manus KV-Prefix Stabilizer:
 * - Relocates volatile timestamps/clock/day-counter lines from `messages[0]` to the dynamic tail
 *   (appended cleanly onto the active user turn) so the static system prefix stays byte-identical.
 * - Maintains a monotonic append-only canonical tool registry across turns in the session:
 *   previously seen tools keep their exact byte order & schema; newly routed tools append at the
 *   tail so slot KV caches are never churned by tool-router shuffling.
 * - Computes exact SHA-256 static prefix fingerprints and common-prefix token reuse ratios.
 */
export class SessionKvPrefixStabilizer<TTool extends KvToolSpecLike = KvToolSpecLike> {
  private readonly sessionToolOrder: string[] = [];
  /** The order of the tools before the conversation was rewritten. */
  private earlierToolOrder: readonly string[] = [];
  private readonly sessionToolsByName = new Map<string, TTool>();
  /**
   * Append-only per-user-turn session-context pin map (`userTurnOrdinal -> dynamicTail`).
   * Keeps earlier user turns (`0..N-1`) 100% byte-identical across multi-turn conversations
   * so moving session context never invalidates KV prefixes retroactively!
   */
  private readonly pinnedTailByUserOrdinal = new Map<number, string>();
  private frozenBaseSystemPrompt: string | null = null;
  private frozenNonDailySystemBody: string | null = null;
  private frozenDailySignature: string | null = null;
  private frozenMemoriesBlock: string | null = null;
  private frozenSystemWithoutMemories: string | null = null;
  private lastPinnedTail: string | null = null;
  private lastPrefixFingerprint: string | null = null;
  private lastPromptSerialization: string | null = null;
  private totalSteps = 0;
  private staticPrefixHits = 0;
  private staticPrefixMisses = 0;
  private cumulativeReuseNumerator = 0;
  private cumulativeReuseDenominator = 0;
  private dynamicLinesRelocated = 0;
  private readonly invalidationReasons: string[] = [];

  /**
   * For a conversation whose messages were rewritten: what was kept of them no longer holds. The
   * tools stand before all of it, so those still offered stay in their order.
   */
  forgetMessages(): void {
    const order = this.sessionToolOrder.length > 0 ? [...this.sessionToolOrder] : this.earlierToolOrder;
    this.reset();
    this.earlierToolOrder = order;
  }

  /** Resets session KV tracking (e.g., on `newConversation()`). */
  reset(): void {
    this.earlierToolOrder = [];
    this.sessionToolOrder.length = 0;
    this.sessionToolsByName.clear();
    this.pinnedTailByUserOrdinal.clear();
    this.frozenBaseSystemPrompt = null;
    this.frozenNonDailySystemBody = null;
    this.frozenDailySignature = null;
    this.frozenMemoriesBlock = null;
    this.frozenSystemWithoutMemories = null;
    this.lastPinnedTail = null;
    this.lastPrefixFingerprint = null;
    this.lastPromptSerialization = null;
    this.totalSteps = 0;
    this.staticPrefixHits = 0;
    this.staticPrefixMisses = 0;
    this.cumulativeReuseNumerator = 0;
    this.cumulativeReuseDenominator = 0;
    this.dynamicLinesRelocated = 0;
    this.invalidationReasons.length = 0;
  }

  /** What `stabilize` would make of a request that is not sent: nothing is kept of it. */
  preview<TMsg extends FoldableWireMessage>(
    input: StabilizeWireRequestInput<TMsg, TTool>,
  ): StabilizeWireRequestOutput<TMsg, TTool> {
    const twin = new SessionKvPrefixStabilizer<TTool>();
    twin.earlierToolOrder = this.earlierToolOrder;
    twin.sessionToolOrder.push(...this.sessionToolOrder);
    for (const [name, tool] of this.sessionToolsByName) twin.sessionToolsByName.set(name, tool);
    for (const [turn, tail] of this.pinnedTailByUserOrdinal) {
      twin.pinnedTailByUserOrdinal.set(turn, tail);
    }
    twin.frozenBaseSystemPrompt = this.frozenBaseSystemPrompt;
    twin.frozenNonDailySystemBody = this.frozenNonDailySystemBody;
    twin.frozenDailySignature = this.frozenDailySignature;
    twin.frozenMemoriesBlock = this.frozenMemoriesBlock;
    twin.frozenSystemWithoutMemories = this.frozenSystemWithoutMemories;
    twin.lastPinnedTail = this.lastPinnedTail;
    return twin.stabilize(input);
  }

  /**
   * Produces a KV-prefix-stabilized wire request (`messages` + canonical monotonic `tools`)
   * without mutating the caller's arrays.
   */
  stabilize<TMsg extends FoldableWireMessage>(
    input: StabilizeWireRequestInput<TMsg, TTool>,
  ): StabilizeWireRequestOutput<TMsg, TTool> {
    // 1. Keep core built-in tools canonically ordered at the front of `tools[]` (without
    //    scrambling JSON Schema key order unless `canonicalizeToolSchemas: true`), while
    //    maintaining append-only ordering across turns in a session so non-core or transient
    //    tools never interleave inside the core KV prefix.
    const rawIncoming: readonly TTool[] =
      input.canonicalizeToolSchemas === true
        ? canonicalizeToolSchemasForKvPrefix(input.tools)
        : input.tools.filter((t) => Boolean(t?.function?.name));
    let incomingList: readonly TTool[] =
      input.canonicalizeToolSchemas === true || rawIncoming.length <= 1
        ? rawIncoming
        : (() => {
            const coreSlice: TTool[] = [];
            const nonCoreSlice: TTool[] = [];
            for (const tool of rawIncoming) {
              const idx = CORE_ORDER_INDEX.get(tool.function.name);
              if (idx !== undefined && idx < ALWAYS_CORE_TOOL_COUNT) coreSlice.push(tool);
              else nonCoreSlice.push(tool);
            }
            if (coreSlice.length === 0) return rawIncoming;
            coreSlice.sort(
              (a, b) =>
                (CORE_ORDER_INDEX.get(a.function.name) ?? 999) -
                (CORE_ORDER_INDEX.get(b.function.name) ?? 999),
            );
            return [...coreSlice, ...nonCoreSlice];
          })();
    if (this.sessionToolOrder.length === 0 && this.earlierToolOrder.length > 0) {
      const place = new Map(this.earlierToolOrder.map((name, i) => [name, i]));
      const placeOf = (tool: TTool): number => place.get(tool.function.name) ?? place.size;
      incomingList = [...incomingList].sort((a, b) => placeOf(a) - placeOf(b));
    }
    const incomingNames = new Set(incomingList.map((t) => t.function.name));
    let addedNewTools = false;
    let mutatedToolSchema = false;

    if (input.allowTools && incomingList.length > 0) {
      for (const tool of incomingList) {
        const name = tool.function.name;
        const existing = this.sessionToolsByName.get(name);
        if (!existing) {
          this.sessionToolOrder.push(name);
          this.sessionToolsByName.set(name, tool);
          addedNewTools = true;
        } else if (JSON.stringify(existing) !== JSON.stringify(tool)) {
          this.sessionToolsByName.set(name, tool);
          mutatedToolSchema = true;
        }
      }
    }

    const preserveWrapUp = !input.allowTools && input.preserveToolsOnWrapUp === true;
    const retainAll = input.monotonicAppendOnly === true;
    const maskedOutToolNames: string[] = [];
    let effectiveTools: TTool[];

    if (preserveWrapUp) {
      effectiveTools = this.sessionToolOrder
        .map((name) => this.sessionToolsByName.get(name))
        .filter((t): t is TTool => t !== undefined);
      maskedOutToolNames.push(...effectiveTools.map((t) => t.function.name));
    } else if (!input.allowTools || incomingList.length === 0) {
      effectiveTools = [];
    } else if (retainAll) {
      effectiveTools = this.sessionToolOrder
        .map((name) => this.sessionToolsByName.get(name))
        .filter((t): t is TTool => t !== undefined);
      for (const name of this.sessionToolOrder) {
        if (!incomingNames.has(name)) maskedOutToolNames.push(name);
      }
    } else {
      // Preserve exact stable prefix order of previously seen tools that remain allowed now.
      effectiveTools = this.sessionToolOrder
        .filter((name) => incomingNames.has(name))
        .map((name) => this.sessionToolsByName.get(name))
        .filter((t): t is TTool => t !== undefined);
    }

    // 2. Relocate volatile dynamic lines out of `messages[0]` (system) with append-only
    //    per-user-turn pinning so earlier turns `1..N-1` stay 100% byte-identical across turns.
    const stabilizedMessages: TMsg[] = input.messages.map((m) => structuredClone(m));
    let staticSystemContent = "";
    let relocatedCount = 0;

    const appendTailToMessage = (candidate: TMsg, tail: string): void => {
      if (typeof candidate.content === "string") {
        if (!candidate.content.includes(tail)) {
          candidate.content = `${candidate.content}\n\n${tail}`;
        }
      } else if (Array.isArray(candidate.content)) {
        const parts = [...candidate.content];
        parts.push({ type: "text", text: `\n${tail}` });
        candidate.content = parts;
      }
    };

    const firstMsg = stabilizedMessages[0];
    if (firstMsg && firstMsg.role === "system" && typeof firstMsg.content === "string") {
      // Sub-day volatile lines (`Current time:`, `Timestamp:`, `[clock]`, etc.) are ALWAYS
      // relocated so per-turn clocks never invalidate KV prefixes. Daily lines (`Today is ...`,
      // `This is day N...`) stay untouched in `messages[0]` on Turn 1 (zero Turn-0 user-message
      // distortion!) and are relocated ONLY if `relocateDailyDateLines: true` OR if midnight
      // rollover actually changes them mid-session relative to Turn 1's frozen prefix.
      const subDaySplit = splitStaticSystemPrefix(firstMsg.content, { includeDailyLines: false });
      const dailySplit = splitStaticSystemPrefix(subDaySplit.staticPrefix, {
        includeDailyLines: true,
      });
      const currentDailyLines = dailySplit.relocatedLines;
      const currentDailySig = currentDailyLines.join("\n");
      const relocatedLines: string[] = [...subDaySplit.relocatedLines];

      // Extract `<memories>...</memories>` so mid-session memory writes (including Turn 1 without
      // `<memories>` -> Turn 2 first `<memories>` write) relocate onto the active user turn tail
      // rather than mutating Turn 1's frozen `messages[0]` KV prefix!
      const memMatches = dailySplit.staticPrefix.match(/<memories>[\s\S]*?<\/memories>/gi);
      const currentMemBlock = memMatches && memMatches.length > 0 ? memMatches.join("\n") : null;
      const currentWithoutMem = dailySplit.staticPrefix
        .replace(/\n?<memories>[\s\S]*?<\/memories>\n?/gi, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      if (input.relocateDailyDateLines === true) {
        staticSystemContent = dailySplit.staticPrefix;
        relocatedLines.push(...currentDailyLines);
        firstMsg.content = dailySplit.staticPrefix;
      } else if (this.frozenBaseSystemPrompt === null) {
        this.frozenBaseSystemPrompt = subDaySplit.staticPrefix;
        this.frozenNonDailySystemBody = dailySplit.staticPrefix;
        this.frozenDailySignature = currentDailySig;
        this.frozenMemoriesBlock = currentMemBlock;
        this.frozenSystemWithoutMemories = currentWithoutMem;
        staticSystemContent = subDaySplit.staticPrefix;
        firstMsg.content = subDaySplit.staticPrefix;
      } else if (
        this.frozenSystemWithoutMemories !== null &&
        currentWithoutMem === this.frozenSystemWithoutMemories &&
        (currentDailySig !== this.frozenDailySignature ||
          currentMemBlock !== this.frozenMemoriesBlock)
      ) {
        // Midnight date rollover AND/OR mid-session `<memories>` update: keep Turn 1's exact
        // frozen `messages[0]` 100% byte-identical and relocate ONLY the changed lines/memories
        // onto the active user turn tail!
        staticSystemContent = this.frozenBaseSystemPrompt;
        firstMsg.content = this.frozenBaseSystemPrompt;
        if (currentDailySig !== this.frozenDailySignature) {
          relocatedLines.push(...currentDailyLines);
        }
        if (currentMemBlock !== null && currentMemBlock !== this.frozenMemoriesBlock) {
          relocatedLines.push(currentMemBlock.replace(/\s*\n\s*/g, " "));
        }
      } else {
        staticSystemContent = subDaySplit.staticPrefix;
        firstMsg.content = subDaySplit.staticPrefix;
      }

      const dynamicTail =
        relocatedLines.length > 0 ? `[Session context] ${relocatedLines.join(" | ")}` : "";
      if (relocatedLines.length > 0) {
        relocatedCount = relocatedLines.length;
        this.dynamicLinesRelocated += relocatedCount;
      }

      const userIndices: number[] = [];
      for (let i = 1; i < stabilizedMessages.length; i += 1) {
        if (stabilizedMessages[i]?.role === "user") {
          userIndices.push(i);
        }
      }

      if (userIndices.length === 0) {
        if (dynamicTail) {
          stabilizedMessages.push({
            role: "user",
            content: dynamicTail,
          } as TMsg);
          this.lastPinnedTail = dynamicTail;
        }
      } else {
        // Re-apply every previously pinned tail to its exact historical user turn
        // so earlier messages NEVER mutate retroactively on subsequent turns!
        let currentTailAlreadyPresent = false;
        for (let ord = 0; ord < userIndices.length; ord += 1) {
          const pinned = this.pinnedTailByUserOrdinal.get(ord);
          const msgIdx = userIndices[ord];
          const msg = msgIdx !== undefined ? stabilizedMessages[msgIdx] : undefined;
          if (pinned && msg) {
            appendTailToMessage(msg, pinned);
            if (dynamicTail && pinned === dynamicTail) {
              currentTailAlreadyPresent = true;
            }
          }
        }

        // Only pin a new dynamic tail onto the newest user turn when volatile lines actually
        // exist and differ from the last pinned tail (and that user turn is not already frozen).
        if (dynamicTail) {
          const newestOrd = userIndices.length - 1;
          const newestIdx = userIndices[newestOrd];
          const newestMsg = newestIdx !== undefined ? stabilizedMessages[newestIdx] : undefined;
          const needsNewPin =
            !currentTailAlreadyPresent &&
            (this.lastPinnedTail !== dynamicTail || this.pinnedTailByUserOrdinal.size === 0);
          if (needsNewPin && newestMsg && !this.pinnedTailByUserOrdinal.has(newestOrd)) {
            appendTailToMessage(newestMsg, dynamicTail);
            this.pinnedTailByUserOrdinal.set(newestOrd, dynamicTail);
            this.lastPinnedTail = dynamicTail;
          }
        }
      }
    }

    // 3. Measure exact prefix fingerprint & common-prefix reuse against previous step.
    const toolsJson = JSON.stringify(effectiveTools);
    const prefixPayload = `${toolsJson}\0${staticSystemContent}`;
    const prefixFingerprint = createHash("sha256").update(prefixPayload, "utf8").digest("hex").slice(0, 16);
    const fullSerialization = `${prefixPayload}\0${JSON.stringify(stabilizedMessages)}`;

    this.totalSteps += 1;
    let staticPrefixHit: boolean;
    let stepReuseRatio: number;

    if (this.lastPrefixFingerprint === null) {
      // Cold turn 1: no cache yet.
      staticPrefixHit = false;
      stepReuseRatio = 0;
    } else if (this.lastPrefixFingerprint === prefixFingerprint) {
      staticPrefixHit = true;
      this.staticPrefixHits += 1;
      const commonChars = this.lastPromptSerialization
        ? longestCommonPrefixLength(this.lastPromptSerialization, fullSerialization)
        : prefixPayload.length;
      const denom = Math.max(1, fullSerialization.length);
      stepReuseRatio = Number(Math.min(1, commonChars / denom).toFixed(4));
      this.cumulativeReuseNumerator += commonChars;
      this.cumulativeReuseDenominator += denom;
    } else {
      staticPrefixHit = false;
      this.staticPrefixMisses += 1;
      const reason = !input.allowTools
        ? "wrapup-tools-omitted"
        : mutatedToolSchema
          ? "tool-schema-mutated"
          : addedNewTools
            ? "new-tools-appended"
            : "system-prefix-changed";
      this.invalidationReasons.push(reason);
      const commonChars = this.lastPromptSerialization
        ? longestCommonPrefixLength(this.lastPromptSerialization, fullSerialization)
        : 0;
      const denom = Math.max(1, fullSerialization.length);
      stepReuseRatio = Number(Math.min(1, commonChars / denom).toFixed(4));
      this.cumulativeReuseNumerator += commonChars;
      this.cumulativeReuseDenominator += denom;
    }

    this.lastPrefixFingerprint = prefixFingerprint;
    this.lastPromptSerialization = fullSerialization;

    return {
      messages: stabilizedMessages,
      tools: effectiveTools,
      maskedOutToolNames,
      ...(preserveWrapUp && effectiveTools.length > 0 ? { toolChoice: "none" as const } : {}),
      prefixFingerprint,
      staticPrefixHit,
      stepReuseRatio,
      relocatedDynamicLines: relocatedCount,
    };
  }

  getMetrics(): KvPrefixMetrics {
    const warmSteps = Math.max(0, this.totalSteps - 1);
    const staticPrefixHitRate =
      warmSteps > 0 ? Number((this.staticPrefixHits / warmSteps).toFixed(4)) : 1;
    const estimatedKvReuseRatio =
      this.cumulativeReuseDenominator > 0
        ? Number((this.cumulativeReuseNumerator / this.cumulativeReuseDenominator).toFixed(4))
        : 0;
    return {
      totalSteps: this.totalSteps,
      staticPrefixHits: this.staticPrefixHits,
      staticPrefixMisses: this.staticPrefixMisses,
      staticPrefixHitRate,
      estimatedKvReuseRatio,
      monotonicToolCount: this.sessionToolOrder.length,
      dynamicLinesRelocated: this.dynamicLinesRelocated,
      lastPrefixFingerprint: this.lastPrefixFingerprint,
      invalidationReasons: this.invalidationReasons.slice(),
    };
  }
}
