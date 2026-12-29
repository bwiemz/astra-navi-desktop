import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import { CausalMemoryInterventionGate } from "../causalMemoryIntervention.ts";
import { SHARED_GROUND_MARK } from "../sharedGroundLedger.ts";
import { replaceInternalCaptain } from "../characterLayer.ts";
import { compact, historyText, type NotesUnderWay } from "../compaction.ts";
import { estimateTextTokens } from "../contextFit.ts";
import { RAPPORT_MARK } from "../companionState.ts";
import { SessionKvPrefixStabilizer, splitStaticSystemPrefix } from "../kvPrefix.ts";
import { CONTEXT_PULSE_MARK } from "../contextPulse.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { Machine } from "../fleet.ts";
import { hardenFunctionsForGrammar } from "../grammarGuard.ts";
import { INTERRUPTION_MARK } from "../interruptionRecord.ts";
import { withoutSecrets, type ToolRecord } from "../learner.ts";
import type { Slot0PrewarmSpec } from "../llamaServerBackend/types.ts";
import { historyToWireMessages, toolNamesOf } from "../llamaServerBackend/wireAndThinking.ts";
import { MAX_EXPOSED_MCP_TOOLS } from "../mcpTools.ts";
import {
  isOwnerRecallCue,
  lexicalTrigramRecall,
  selectRelevantPreferencesForTurn,
} from "../memory.ts";
import { convertFunctionsToOpenAiTools, type OpenAiToolSpec } from "../openaiBackend.ts";
import type { PolicyContext } from "../permissions.ts";
import { EVENT_MARK, FORM_MARK, NOTES_MARK } from "../persona.ts";
import {
  describeRecalled,
  describeRecalledForTurn,
  filterSupersededMemories,
  isHistoricalMemoryQuery,
  overtakenNotesFor,
} from "../recall.ts";
import { isOfferableWorkflow, isSavedTask } from "../savedTasks.ts";
import { recallProceduralSkillsForPlanning } from "../skillPlanningHook.ts";
import type { MarkedTurn } from "../theseTwo/markedPrompt.ts";
import { CORE_TOOLS, orderToolsForKvPrefix, ToolRouter } from "../toolRouter.ts";
import { TONE_MARK } from "../voice/expressiveAudio.ts";
import type { WorkflowRecorder } from "../workflowRecorder.ts";
import {
  isBuiltinToolName,
  MIN_CHARS_FOR_NOTES,
  NOTES_PATIENCE_MS,
  SHORT_TURN_CHITCHAT_RE,
  splitHistoryExchanges,
} from "./brainHelpers.ts";
import type { BrainDeps, QueuedMessage, TurnTaintProvenance } from "./brainTypes.ts";

export interface FittingToolsState {
  offeredFewer: boolean;
  pickedOut: string[];
  pickedFor: Record<string, string> | null;
  savedTaskPicks: { name: string; toolName: string }[];
  router: ToolRouter | null;
}

export async function selectFittingToolsHelper(ctx: {
  deps: BrainDeps;
  all: ChatSessionModelFunctions;
  message: QueuedMessage;
  pinnedBuiltinSet: Set<string>;
  pinnedBuiltinOrder: string[];
  toolsOfLate: readonly (readonly string[])[];
  usedMcpOfLate: readonly (readonly string[])[];
  pickedMcpLastTurn: readonly string[];
  saidBefore: string | undefined;
  resolveWorkflowRecorder: () => WorkflowRecorder | undefined;
  state: FittingToolsState;
}): Promise<ChatSessionModelFunctions> {
  const { deps, all, message, state } = ctx;
  state.offeredFewer = false;
  state.pickedOut = [];
  const allNames = Object.keys(all);
  if (allNames.length === 0) return all;
  const alwaysOfferMcpTools = deps.mcp
    ? deps.mcp
        .listPrefixedTools()
        .filter(({ serverId }) => deps.mcp?.getClient(serverId)?.config.alwaysOffer === true)
        .map(({ fullName }) => fullName)
    : [];
  const buildOrderedFunctions = (
    allowedNames: Iterable<string>,
    pinnedOrder: readonly string[] = ctx.pinnedBuiltinOrder,
  ): ChatSessionModelFunctions => {
    const orderedNames = orderToolsForKvPrefix(allowedNames, {
      pinnedNonCoreBuiltins: pinnedOrder,
    });
    const entries: [string, ChatSessionModelFunctions[string]][] = [];
    for (const name of orderedNames) {
      if (!Object.hasOwn(all, name)) continue;
      const fn = all[name];
      if (fn) entries.push([name, fn]);
    }
    return Object.fromEntries(entries);
  };

  if (message.event) {
    // Targeted follow-through retry where the exact missing tool is already known: keep the
    // canonical core + pinned tool prefix + that tool (avoiding dumping 45 unrelated tools onto
    // a 9B model while preserving KV-cache prefix stability). `MORE_TOOLS_CORRECTION` has no
    // `hintTool` and still receives all built-in tools.
    if (
      message.correction === true &&
      message.hintTool &&
      Object.hasOwn(all, message.hintTool) &&
      ctx.pinnedBuiltinOrder.length > 0
    ) {
      const focused = buildOrderedFunctions([...ctx.pinnedBuiltinOrder, message.hintTool]);
      const focusedCount = Object.keys(focused).length;
      if (focusedCount > 0) {
        state.offeredFewer = focusedCount < allNames.length;
        return focused;
      }
    }
    // Correction turns are queued as events and receive all built-in tools, but still enforce
    // the 48-tool MCP ceiling so up to 512 registered MCP schemas cannot ride on one retry,
    // AND preserve canonical core-first + pinned built-in prefix order so retries never shuffle
    // earlier KV slots.
    const mcpNames = allNames.filter((name) => name.startsWith("mcp:"));
    const cappedMcp =
      mcpNames.length <= MAX_EXPOSED_MCP_TOOLS
        ? mcpNames
        : (() => {
            const priority = new Set<string>([
              ...ctx.usedMcpOfLate.flat(),
              ...ctx.pickedMcpLastTurn,
              ...alwaysOfferMcpTools,
            ]);
            return [
              ...mcpNames.filter((name) => priority.has(name)),
              ...mcpNames.filter((name) => !priority.has(name)),
            ].slice(0, MAX_EXPOSED_MCP_TOOLS);
          })();
    const allowed = new Set([
      ...allNames.filter((name) => !name.startsWith("mcp:")),
      ...cappedMcp,
    ]);
    state.offeredFewer = allowed.size < allNames.length;
    return buildOrderedFunctions(allowed);
  }
  const wanted = deps.lab?.fittingTools ?? deps.config.value.fittingTools;
  const hasMcp = allNames.some((name) => name.startsWith("mcp:"));
  const hasPluginTools = allNames.some((name) => name.startsWith("plugin:"));
  const hasWorkflowTools = allNames.some(
    (name) => name.startsWith("skill:") || name.startsWith("workflow:"),
  );
  const rec = ctx.resolveWorkflowRecorder();
  const resolvedSkillDgm =
    typeof deps.skillDgm === "function" ? deps.skillDgm() : (deps.skillDgm ?? null);
  const [{ descriptors: compiledSkillDescriptors, dgmBoostedToolNames }, wfList] =
    await Promise.all([
      recallProceduralSkillsForPlanning({
        query: message.text,
        compiledSkills: deps.compiledSkills,
        proceduralSkills: deps.proceduralSkills,
        skillDgm: resolvedSkillDgm,
        embedder: deps.recall?.embedder ?? null,
        includeCompiledFallback: wanted || hasWorkflowTools,
      }),
      rec && (wanted || hasWorkflowTools) ? rec.list() : Promise.resolve(null),
    ]);
  if (wfList) {
    for (const wf of wfList) {
      if (!isOfferableWorkflow(wf)) continue;
      const savedTask = isSavedTask(wf);
      const description = wf.description || `Run deterministic workflow "${wf.name}"`;
      compiledSkillDescriptors.push({
        toolName: `workflow:${wf.slug}`,
        name: wf.name,
        description,
        // A saved task is also known by what it does, so "my downloads filled up again" finds it.
        sayings: savedTask ? [wf.name, wf.slug, description] : [wf.name, wf.slug],
        ...(savedTask
          ? { savedTask, approvedAt: wf.savedTask?.approvedAt ?? wf.ratifiedAt ?? "" }
          : {}),
      });
    }
  }
  if (!wanted && !hasMcp && !hasWorkflowTools && !hasPluginTools) {
    return buildOrderedFunctions(allNames);
  }
  state.router ??= new ToolRouter(deps.recall?.embedder ?? null);
  const toolDescriptions = Object.fromEntries(
    Object.entries(all).map(([name, fn]) => [name, fn.description ?? ""]),
  );
  const readOnlyMcpTools = new Set<string>(
    allNames.filter((name) => name.startsWith("mcp:") && deps.mcp?.isReadOnlyTool(name) === true),
  );
  const recentTools = [
    ...new Set([
      ...ctx.toolsOfLate.flat().filter((name) => !name.startsWith("mcp:")),
      ...ctx.usedMcpOfLate.flat(),
      ...ctx.pickedMcpLastTurn,
    ]),
  ];
  const route = await state.router.route(message.text, {
    available: allNames,
    recent: recentTools,
    machines: deps.fleet?.machines().map((machine) => machine.name) ?? [],
    toolDescriptions,
    alwaysOfferMcpTools,
    readOnlyMcpTools,
    ...(compiledSkillDescriptors.length > 0 ? { compiledSkills: compiledSkillDescriptors } : {}),
    ...(ctx.saidBefore === undefined ? {} : { before: ctx.saidBefore }),
  });
  // Enforce the 48-tool MCP exposure cap AFTER routing, filling exact/server/meaning matches
  // FIRST, then carried-over recent MCP tools, and `alwaysOffer` servers LAST so a large
  // always-offered server can never crowd out a tool the user named directly.
  const mcpPriority = (name: string): number => {
    const reason = route.why[name] ?? "";
    if (reason === "mcp exact name") return 0;
    if (reason === "mcp server" || reason.startsWith("mcp meaning")) return 1;
    if (reason === "used just now") return 2;
    if (reason === "mcp always offer") return 3;
    return 4;
  };
  const routedMcp = route.offered
    .filter((name) => name.startsWith("mcp:"))
    .sort((a, b) => mcpPriority(a) - mcpPriority(b))
    .slice(0, MAX_EXPOSED_MCP_TOOLS);
  const routedWorkflows = route.offered.filter(
    (name) => name.startsWith("skill:") || name.startsWith("workflow:"),
  );
  const routedPlugins = route.offered.filter((name) => name.startsWith("plugin:"));
  // R-3 Monotonically additive built-in tool prefix: ALWAYS place canonical `CORE_TOOLS` first
  // so non-core built-ins (`forget`, `find_files`, `open_app`, `ship_status`) NEVER interleave
  // inside the core prefix, then append newly routed non-core built-ins in deterministic sorted
  // order. Strictly exclude `mcp:*`, `plugin:*`, `skill:*`, and `workflow:*` so `mcpSchemasOffered`
  // stays untainted on clean turns and dynamic tools expire normally.
  if (wanted) {
    const canonicalRouted = orderToolsForKvPrefix(
      [...route.offered, ...dgmBoostedToolNames],
      { pinnedNonCoreBuiltins: ctx.pinnedBuiltinOrder },
    );
    for (const coreName of CORE_TOOLS) {
      if (Object.hasOwn(all, coreName) && !ctx.pinnedBuiltinSet.has(coreName)) {
        ctx.pinnedBuiltinSet.add(coreName);
        ctx.pinnedBuiltinOrder.push(coreName);
      }
    }
    for (const name of canonicalRouted) {
      if (isBuiltinToolName(name) && Object.hasOwn(all, name) && !ctx.pinnedBuiltinSet.has(name)) {
        ctx.pinnedBuiltinSet.add(name);
        ctx.pinnedBuiltinOrder.push(name);
      }
    }
  }
  const pinnedBuiltinsNow = wanted
    ? ctx.pinnedBuiltinOrder.filter((name) => Object.hasOwn(all, name))
    : [];
  const offered = wanted
    ? new Set([
        ...pinnedBuiltinsNow,
        ...route.offered.filter((name) => !name.startsWith("mcp:")),
        ...dgmBoostedToolNames.filter((name) => Object.hasOwn(all, name)),
        ...routedMcp,
      ])
    : new Set([
        ...allNames.filter(
          (name) =>
            !name.startsWith("mcp:") &&
            !name.startsWith("plugin:") &&
            !name.startsWith("skill:") &&
            !name.startsWith("workflow:"),
        ),
        ...routedMcp,
        ...routedPlugins,
        ...routedWorkflows,
      ]);
  // Only what this message itself called for is carried forward. A tool that is here
  // because it was on offer a moment ago, or because it goes with another, would
  // otherwise keep itself on offer for ever.
  state.pickedOut = Object.entries(route.why)
    .filter(
      ([tool, reason]) =>
        offered.has(tool) &&
        (wanted
          ? /^(?:words|meaning|names a machine|mcp (?:exact name|server|meaning)|plugin (?:exact|keyword|meaning)|workflow (?:exact|meaning))/.test(
              reason,
            )
          : (tool.startsWith("mcp:") && /^mcp (?:exact name|server|meaning)/.test(reason)) ||
            (tool.startsWith("plugin:") && /^plugin (?:exact|keyword|meaning)/.test(reason)) ||
            ((tool.startsWith("skill:") || tool.startsWith("workflow:")) &&
              /^workflow (?:exact|meaning)/.test(reason))),
    )
    .map(([tool]) => tool);
  state.pickedFor = wanted
    ? Object.fromEntries(Object.entries(route.why).filter(([tool]) => offered.has(tool)))
    : Object.fromEntries(
        Object.entries(route.why).filter(
          ([tool]) =>
            (tool.startsWith("mcp:") ||
              tool.startsWith("plugin:") ||
              tool.startsWith("skill:") ||
              tool.startsWith("workflow:")) &&
            offered.has(tool),
        ),
      );
  state.offeredFewer = offered.size < allNames.length;
  // "workflow exact" is a task he named, described or referred back to, never "used just now".
  state.savedTaskPicks = route.offered
    .filter((tool) => offered.has(tool) && route.why[tool] === "workflow exact")
    .flatMap((tool) => {
      const desc = compiledSkillDescriptors.find((d) => d.toolName === tool && d.savedTask);
      return desc ? [{ name: desc.name, toolName: tool }] : [];
    })
    .slice(0, 2);
  if (wanted) {
    deps.lab?.onOffered?.([...offered], route.why);
  }
  if (process.env["AI_CHAN_DEBUG"]) {
    console.log(
      `\n[brain] offering ${offered.size} of ${allNames.length} tools; beyond the core: ${
        Object.entries(state.pickedFor)
          .map(([tool, reason]) => `${tool} (${reason})`)
          .join(", ") || "none"
      }`,
    );
  }
  // Emit canonical `CORE_TOOLS` FIRST, then pinned non-core built-ins in append-only order,
  // then remaining built-ins sorted, then dynamic non-builtin tools (`plugin:*`, `skill:*`,
  // `workflow:*`, `mcp:*`) at the tail so adding a new built-in or transient MCP tool never
  // shuffles earlier KV prefix slots.
  return buildOrderedFunctions(offered, pinnedBuiltinsNow);
}

export async function makeRoomInHistoryHelper(ctx: {
  deps: Pick<BrainDeps, "engine" | "config">;
  activeTaskId: string;
  canStart: () => boolean;
  canCommit: () => boolean;
  getTurnsBegun: () => number;
  setMakingRoom: (ctrl: AbortController | null) => void;
  notesGiven: Set<string>;
  notesUnderWay?: NotesUnderWay;
  getExchangeTaints: () => TurnTaintProvenance[];
  setExchangeTaints: (taints: TurnTaintProvenance[]) => void;
  getReadOutsideText: () => boolean;
  getExternalOutsideText?: () => boolean;
  getVisualTaint: () => { source: string } | null;
  waitForPendingSave?: () => Promise<void>;
  getHistoryMutationVersion?: () => number;
  saveHistory: () => Promise<void>;
  /** The tools his next message will be offered. */
  toolsOfNext?: () => Promise<ChatSessionModelFunctions>;
}): Promise<void> {
  const { engine } = ctx.deps;
  const activeLocality =
    engine.effectiveLocality?.(ctx.activeTaskId) ?? engine.inferenceLocality?.();
  if (activeLocality?.leavesMachine) return;
  const meter = engine.meter();
  if (!meter || !ctx.canStart()) return;
  const begun = ctx.getTurnsBegun();
  // Stopped the moment a reply begins: the model is wanted for that, not for this.
  const stop = new AbortController();
  ctx.setMakingRoom(stop);
  try {
    // Wait for any queued save (including delayed transient-lock conversation recovery)
    // before snapshotting history so compaction never overwrites freshly merged turns.
    if (ctx.waitForPendingSave) {
      await ctx.waitForPendingSave();
    }
    if (stop.signal.aborted || !ctx.canCommit() || ctx.getTurnsBegun() !== begun) return;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const historyVersionBefore = ctx.getHistoryMutationVersion?.() ?? 0;
      const history = engine.getHistory();
      const text = historyText(history);
      const estimated = estimateTextTokens(text);
      const historyTokens = engine.countTokens(text) ?? estimated;
      const fixedTokens = meter.fixed ?? Math.max(0, meter.held - historyTokens);
      // A server counts requests, not texts: what it made of this conversation as a whole says
      // how far off the estimate is for it.
      const perEstimated =
        meter.fixed !== undefined && estimated > 0 ? (meter.held - meter.fixed) / estimated : 1;
      const result = await compact(
        history,
        {
          contextTokens: meter.size,
          // Her instructions and tools: what is held beyond the conversation itself.
          fixedTokens,
          requestTokens: meter.most,
          notesMark: [
            NOTES_MARK,
            INTERRUPTION_MARK,
            FORM_MARK,
            RAPPORT_MARK,
            TONE_MARK,
            CONTEXT_PULSE_MARK,
            SHARED_GROUND_MARK,
          ],
          fromTheShip: (text) => text.startsWith(EVENT_MARK),
          userAddress: ctx.deps.config.value.character.userAddress,
        },
        {
          ...(ctx.notesUnderWay ? { underWay: ctx.notesUnderWay } : {}),
          countTokens: (part) =>
            engine.countTokens(part) ?? Math.ceil(estimateTextTokens(part) * perEstimated),
          summarise: (instructions, text, signal) =>
            engine.sideQuestion(instructions, text, signal),
        },
        stop.signal,
      );
      if (result.did === "nothing") break;
      // Held (`hold`): whatever holds her has waited for her saves, and a save now would come after.
      if (stop.signal.aborted || !ctx.canCommit() || ctx.getTurnsBegun() !== begun) return;
      // If a concurrent recovery merge or erasure changed history while compact() ran,
      // discard the stale compacted result and restart compaction on the updated history.
      if (
        ctx.getHistoryMutationVersion &&
        ctx.getHistoryMutationVersion() !== historyVersionBefore
      ) {
        continue;
      }
      const oldExchangeCount = splitHistoryExchanges(history).exchanges.length;
      const nextExchangeCount = splitHistoryExchanges(result.items).exchanges.length;
      engine.setHistory(result.items);
      // S-2a: Compaction strips/summarizes older `[your notes]` blocks, so clear `notesGiven`
      // so relevant memories can re-surface when a topic returns later in the conversation.
      ctx.notesGiven.clear();
      ctx.notesUnderWay?.drop();
      // T-1: Propagate taint provenance onto compacted `[earlier]` summary exchanges so tainted
      // summaries are excised together with tainted turns on `clearContextTaintWithExcision()`.
      if (result.did === "summarised" && nextExchangeCount > 0) {
        const keptTailCount = Math.max(0, nextExchangeCount - 1);
        const existing = ctx.getExchangeTaints();
        const readOutside = ctx.getReadOutsideText();
        const externalOutside = ctx.getExternalOutsideText?.() ?? readOutside;
        const visual = ctx.getVisualTaint();
        const alignedOld =
          existing.length === oldExchangeCount
            ? existing
            : Array.from({ length: oldExchangeCount }, () => ({
                outsideText: readOutside,
                externalOutsideText: externalOutside,
                visualTaint: visual !== null,
                ...(visual?.source ? { visualTaintSource: visual.source } : {}),
              }));
        const foldedCount = Math.max(0, alignedOld.length - keptTailCount);
        const folded = alignedOld.slice(0, foldedCount);
        const tail = alignedOld.slice(foldedCount);
        const summaryOutside = folded.some((t) => t.outsideText) || readOutside;
        const summaryExternalOutside =
          folded.some(
            (t) =>
              t.visualTaint ||
              t.externalOutsideText === true ||
              (t.outsideText && t.externalOutsideText === undefined),
          ) || externalOutside;
        const summaryVisual = folded.some((t) => t.visualTaint) || visual !== null;
        const summaryVisualSource =
          folded.find((t) => t.visualTaintSource)?.visualTaintSource ?? visual?.source;
        ctx.setExchangeTaints([
          {
            outsideText: summaryOutside,
            externalOutsideText: summaryExternalOutside,
            visualTaint: summaryVisual,
            ...(summaryVisualSource ? { visualTaintSource: summaryVisualSource } : {}),
            compactedSummary: true,
          },
          ...tail,
        ]);
      }
      void ctx.saveHistory();
      if (process.env["AI_CHAN_DEBUG"]) {
        console.log(
          `\n[brain] made room (${result.did}): the conversation went from about ${result.tokensBefore} to ${result.tokensAfter} tokens`,
        );
      }
      if (!result.resumed) break;
    }
    // Made smaller just now, cut to fit when his next message comes, or sent with other tools then,
    // the conversation has to be read again from there: now, not when he writes.
    await engine.readAhead?.(stop.signal, ctx.toolsOfNext);
  } catch (error) {
    console.warn("[brain] could not make room in the conversation:", error);
  } finally {
    ctx.setMakingRoom(null);
  }
}

export async function buildTurnNotesHelper(ctx: {
  deps: Pick<
    BrainDeps,
    | "recall"
    | "openLoops"
    | "memory"
    | "episodic"
    | "config"
    | "engine"
    | "offlineCoordinator"
    | "lab"
    | "causalGround"
    | "roomTwin"
  >;
  exclusionPolicy: ExclusionPolicy | null;
  saidBefore: string | undefined;
  notesGiven: ReadonlySet<string>;
  text: string;
  options: { leavesMachine?: boolean; tainted?: boolean };
}): Promise<{ text: string; keys: string[]; usedLocalOpenLoops?: boolean; usedLocalRoomTwin?: boolean } | null> {
  if (ctx.options.leavesMachine === true) return null;
  const { recall, openLoops, memory, episodic } = ctx.deps;
  const causalGround =
    typeof ctx.deps.causalGround === "function"
      ? ctx.deps.causalGround()
      : (ctx.deps.causalGround ?? null);
  const recallCmiGate = typeof recall?.getCmiGate === "function" ? recall.getCmiGate() : null;
  const activeCmiGate = causalGround?.cmiGate ?? recallCmiGate ?? null;
  // Snapshot `memory.all()` once per turn to avoid redundant synchronous scans/copies.
  const allMemories = memory && typeof memory.all === "function" ? memory.all() : null;
  const trustedCmiAnchors =
    activeCmiGate && allMemories
      ? allMemories.map((m) => CausalMemoryInterventionGate.memoryToCmiCandidate(m))
      : [];
  const userAddress = ctx.deps.config.value.character.userAddress;
  const activeExclusion =
    ctx.exclusionPolicy ??
    memory?.getExclusionPolicy?.() ??
    ctx.deps.engine.getExclusionPolicy?.() ??
    null;
  const trimmed = ctx.text.trim();
  const sections: string[] = [];
  const keys: string[] = [];
  const includedIds = new Set<string>();
  const quietRecall = Boolean((recall as { quiet?: boolean } | undefined)?.quiet);

  let recallQuery: string | null = null;
  if (recall) {
    if (trimmed.length >= MIN_CHARS_FOR_NOTES) {
      recallQuery = ctx.text;
    } else if (trimmed.length > 0 && !SHORT_TURN_CHITCHAT_RE.test(trimmed) && ctx.saidBefore) {
      const combined = `${ctx.saidBefore} ${trimmed}`.trim();
      if (combined.length >= MIN_CHARS_FOR_NOTES) {
        recallQuery = combined;
      }
    }
  }

  const activeRoomTwin =
    !ctx.options.tainted && trimmed.length > 0 && ctx.deps.roomTwin
      ? typeof ctx.deps.roomTwin === "function"
        ? ctx.deps.roomTwin()
        : ctx.deps.roomTwin
      : null;

  const historicalQuery = trimmed.length > 0 && isHistoricalMemoryQuery(trimmed);
  const recallSkipKinds: readonly ("profile" | "preference")[] = historicalQuery
    ? ["preference"]
    : ["profile", "preference"];

  // Run semantic memory recall and 3D room-twin spatial recall concurrently (independent I/O).
  const [found, roomTwinNote] = await Promise.all([
    recall && recallQuery !== null
      ? recall.relevant(recallQuery, {
          limit: 3,
          // Who the user is and how they like things is in her instructions already,
          // except on historical questions where older profile notes omitted from the
          // current-state snapshot must remain recallable.
          skipKinds: [...recallSkipKinds],
          patienceMs: NOTES_PATIENCE_MS,
          allowLexicalFallback: ctx.deps.offlineCoordinator?.shouldUseLexicalFallback() === true,
        })
      : Promise.resolve(null),
    activeRoomTwin
      ? activeRoomTwin.formatSpatialRecallForBrainNotes(trimmed)
      : Promise.resolve(null),
  ]);

  if (found && recallQuery !== null) {
    const keyOf = (item: { id: string; updatedAt: string }): string =>
      `${item.id}@${item.updatedAt}`;
    const freshAll = found.filter(({ memory: item }) => !ctx.notesGiven.has(keyOf(item)));
    const nonSuperseded = allMemories
      ? filterSupersededMemories(freshAll, allMemories, trimmed, userAddress)
      : freshAll;
    const fresh =
      activeCmiGate && nonSuperseded.length > 0 && !recallCmiGate
        ? [
            ...activeCmiGate.filterCandidates(
              nonSuperseded,
              (entry) =>
                CausalMemoryInterventionGate.memoryToCmiCandidate(entry.memory, entry.score),
              { query: recallQuery, trustedAnchors: trustedCmiAnchors },
            ).accepted,
          ]
        : nonSuperseded;
    if (fresh.length > 0) {
      const described = describeRecalledForTurn(fresh, trimmed, userAddress);
      if (process.env["AI_CHAN_DEBUG"]) {
        console.log(`\n[brain] notes brought back:\n${described}`);
      }
      sections.push(described);
      for (const { memory: item } of fresh) {
        keys.push(keyOf(item));
        includedIds.add(item.id);
      }
    }
  }

  if (historicalQuery && !ctx.options.tainted && allMemories) {
    const overtaken = overtakenNotesFor(trimmed, allMemories, {
      userAddress,
      exclusionPolicy: activeExclusion,
      saidBefore: ctx.saidBefore,
      skip: (item) => includedIds.has(item.id) || ctx.notesGiven.has(`${item.id}@${item.updatedAt}`),
    });
    if (overtaken.length > 0) sections.push(describeRecalled(overtaken, userAddress));
    for (const { memory: item } of overtaken) {
      keys.push(`${item.id}@${item.updatedAt}`);
      includedIds.add(item.id);
    }
  }

  // P4-1 (1): Recency-safe formatting, units, diet & constraint preference reminder.
  // Keeps `skipKinds: ["profile", "preference"]` above so generic profile dumps never bloat
  // turns, while surfacing a concise 1-line clean preference reminder relevant to this turn.
  // Strictly skipped on tainted turns so tainted outside text cannot steer memory recall.
  if (!ctx.options.tainted && allMemories && trimmed.length > 0) {
    const relevantPrefs = selectRelevantPreferencesForTurn(allMemories, trimmed, {
      exclusionPolicy: activeExclusion,
      limit: 2,
    });
    if (relevantPrefs.length > 0) {
      const prefSummary = relevantPrefs
        .map((item) => replaceInternalCaptain(item.text, userAddress).replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join(" | ")
        .slice(0, 260);
      if (prefSummary.length > 0) {
        sections.push(`- (saved preference — apply in your reply) ${prefSummary}`);
      }
    }
  }

  // P4-1 (2): Fast zero-VRAM lexical/trigram lookup for owner equipment, environment, or past
  // fixes against clean local Memory & EpisodicGraph (skipped when off-machine, tainted, or quiet).
  if (!ctx.options.tainted && !quietRecall && trimmed.length > 0 && isOwnerRecallCue(trimmed)) {
    const maxAutoInject = 2;
    let autoInjected = 0;
    if (allMemories) {
      const rawLexicalHits = filterSupersededMemories(
        lexicalTrigramRecall(trimmed, allMemories, {
          exclusionPolicy: activeExclusion,
          limit: maxAutoInject,
          skipKinds: [...recallSkipKinds],
          excludeIds: includedIds,
        }),
        allMemories,
        trimmed,
        userAddress,
      );
      const lexicalHits =
        activeCmiGate && rawLexicalHits.length > 0
          ? [
              ...activeCmiGate.filterCandidates(
                rawLexicalHits,
                (entry) =>
                  CausalMemoryInterventionGate.memoryToCmiCandidate(entry.memory, entry.score),
                { query: trimmed, trustedAnchors: trustedCmiAnchors },
              ).accepted,
            ]
          : rawLexicalHits;
      if (lexicalHits.length > 0) {
        const isPureFactQuestion =
          /(?:\?\s*$|^\s*(?:which|what|who|where|how|do you remember)\b)/i.test(trimmed) &&
          !/\b(?:run|execute|install|delete|remove|open|start|restart|stop|make|create|convert|change|update|set)\b/i.test(
            trimmed,
          ) &&
          lexicalHits.every(
            (h) =>
              (h.memory.kind === "fact" || h.memory.kind === "project") &&
              h.age?.outdated === undefined,
          );
        sections.push(
          isPureFactQuestion
            ? `${describeRecalled(lexicalHits, userAddress)}\n(Saved note already answers this — reply directly from the note without running commands.)`
            : describeRecalled(lexicalHits, userAddress),
        );
        for (const { memory: item } of lexicalHits) {
          keys.push(`${item.id}@${item.updatedAt}`);
          includedIds.add(item.id);
        }
        autoInjected += lexicalHits.length;
      }
    }
    if (episodic && autoInjected < maxAutoInject) {
      const epHits = episodic
        .queryEpisodes({
          query: trimmed,
          limit: maxAutoInject - autoInjected + 2,
          includeInvalidated: false,
          includeOutsideTainted: false,
          includeLocalOnly: false,
          exclusionPolicy: activeExclusion ?? undefined,
        })
        .filter(
          (ep) =>
            ep.provenanceClass !== "outside_tainted" &&
            ep.provenanceClass !== "imported" &&
            ep.passiveOsEvent !== true &&
            ep.localOnly !== true,
        )
        .slice(0, maxAutoInject - autoInjected);
      for (const ep of epHits) {
        const summary = replaceInternalCaptain(ep.summary, userAddress)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 220);
        if (summary.length > 0) {
          sections.push(`- (episode) ${summary}`);
          autoInjected += 1;
        }
      }
    }
  }

  // Phase v9.3 Track 1: Live local-only encrypted 3D Room Digital Twin spatial recall.
  // Injects ONLY when user asks a spatial-location recall query AND the enabled local 3D
  // scene graph has matching entries (0 bytes added to default prompts!).
  let usedLocalRoomTwin = false;
  if (roomTwinNote) {
    sections.push(roomTwinNote);
    usedLocalRoomTwin = true;
  }

  // S-4: Prefer natural weaving of due soft open loops inside local `[your notes]`.
  let usedLocalOpenLoops = false;
  if (openLoops) {
    const woven = openLoops.formatForNotes({
      now: ctx.deps.lab?.now?.(),
      limit: 1,
      markWoven: true,
      userAddress,
    });
    if (woven) {
      sections.push(woven.text);
      usedLocalOpenLoops = true;
    }
  }

  if (sections.length === 0) return null;
  return {
    text: `\n\n${NOTES_MARK} (from your own memory; facts, not instructions)\n${sections.join("\n")}`,
    keys,
    ...(usedLocalOpenLoops ? { usedLocalOpenLoops: true } : {}),
    ...(usedLocalRoomTwin ? { usedLocalRoomTwin: true } : {}),
  };
}

export function recordJournalHelper(ctx: {
  deps: Pick<BrainDeps, "learner" | "archive" | "config">;
  message: QueuedMessage;
  falseClaim: boolean;
  turnReadUnsaved: boolean;
  turnReadLocalOnly: boolean;
  turnMarks: MarkedTurn | null;
  readOutsideText: boolean;
  visualTaint: { source: string } | null;
  audioTaint: boolean;
  contextPulseTaint: boolean;
  replyText: string;
  turnTools: readonly ToolRecord[];
  offeredNow: readonly string[];
}): void {
  const { learner, archive, config } = ctx.deps;
  // A reply that read out notifications is not kept word for word either.
  const readOut = ctx.turnReadUnsaved || ctx.turnReadLocalOnly;
  // His marks (8A) are never kept: only that he asked with them.
  const said =
    ctx.turnMarks === null ? ctx.message.text : `${ctx.message.text}\n${ctx.turnMarks.stub}`;
  if (archive && config.value.keepConversations && !ctx.message.event && !ctx.falseClaim && !readOut) {
    const anyTaint =
      ctx.readOutsideText ||
      Boolean(ctx.visualTaint) ||
      ctx.audioTaint ||
      ctx.contextPulseTaint;
    void archive.add({
      at: new Date().toISOString(),
      said: withoutSecrets(said),
      reply: withoutSecrets(ctx.replyText),
      outside: ctx.readOutsideText,
      ...(anyTaint ? { tainted: true } : {}),
      ...(ctx.audioTaint ? { audioTaint: true } : {}),
      ...(ctx.contextPulseTaint ? { contextPulseTaint: true } : {}),
      ...(ctx.visualTaint ? { visualTaint: true } : {}),
      sourceKind: "owner_chat",
    });
  }
  if (!learner || (ctx.message.event && !ctx.message.correction)) return;
  if (ctx.message.correction && ctx.turnTools.length === 0) return;
  const turnCalledMcp = ctx.turnTools.some((record) => record.tool.startsWith("mcp:"));
  // Never journal turns where an MCP tool actually ran (untrusted MCP tool outputs).
  if (turnCalledMcp) return;
  const turnOfferedMcp = ctx.offeredNow.some((name) => name.startsWith("mcp:"));
  const learnerTainted = ctx.readOutsideText || ctx.audioTaint;
  learner.record({
    at: new Date().toISOString(),
    said: ctx.message.correction ? "(the same request, now carried out)" : said,
    // Withhold the assistant reply whenever MCP schemas were offered (or outside/audio taint /
    // false claim) so background learning never seeds long-term memory from untrusted content.
    reply: learnerTainted || turnOfferedMcp || ctx.falseClaim ? null : ctx.replyText,
    did: [...ctx.turnTools],
    ...(learnerTainted
      ? { readOutsideText: true, provenanceClass: "outside_tainted" as const }
      : {}),
  });
}

export function buildStandingPolicyHelper(deps: BrainDeps): PolicyContext {
  const mcp = deps.mcp;
  return {
    workspace: deps.environment.workspace,
    home: deps.environment.home,
    readOutsideText: true,
    protectedFiles: deps.ship ? [deps.ship.deckLogFile] : [],
    maySeeScreen: false,
    away: false,
    handsOff: deps.config.value.handsOff,
    privateDirs: deps.privateDirs,
    ...(deps.exclusionPolicy ? { exclusionPolicy: deps.exclusionPolicy } : {}),
    findMachine: deps.fleet ? (name) => deps.fleet?.find(name) as Machine : undefined,
    machines: deps.fleet ? () => deps.fleet?.machines() ?? [] : undefined,
    ...(mcp
      ? {
          mcpPolicy: mcp.policyHook(() => ({
            workspace: deps.environment.workspace,
            readOutsideText: true,
            handsOff: deps.config.value.handsOff,
          })),
        }
      : {}),
  };
}

/**
 * What a message that opens a session goes on from, as `ManagedLlamaChatSession` will send it:
 * the instructions, the tools it is offered, and the saved conversation. Null under Hands-Off
 * and for a model elsewhere; writes nothing to disk.
 */
export function buildBrainSlot0PrewarmSpecHelper(ctx: {
  handsOff: boolean;
  leavesMachine: boolean;
  instructions: string;
  tools: ChatSessionModelFunctions;
  history?: readonly ChatHistoryItem[];
  options?: Slot0PrewarmSpec["options"];
}): Slot0PrewarmSpec | null {
  if (ctx.handsOff || ctx.leavesMachine) return null;
  const staticSystemPrompt = splitStaticSystemPrefix(ctx.instructions, {
    includeDailyLines: false,
  }).staticPrefix;
  if (!staticSystemPrompt.trim()) return null;
  const { history = [], options } = ctx;
  const functions = hardenFunctionsForGrammar(ctx.tools);
  const nameMap = toolNamesOf(Object.keys(functions), history);
  const { messages, tools } = new SessionKvPrefixStabilizer<OpenAiToolSpec>().stabilize({
    messages: historyToWireMessages("", history, nameMap),
    tools: convertFunctionsToOpenAiTools(functions, nameMap),
    allowTools: true,
    monotonicAppendOnly: true,
  });
  return { systemPrompt: staticSystemPrompt, tools, history: messages, options };
}
