import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { createPluginTools, type ToolHost } from "../agentTools.ts";
import {
  DEFERRED_TOOL_ACTIVATION_THRESHOLD,
  DEFERRED_TOOL_AUTO_THRESHOLD,
} from "../deferredToolCatalog.ts";
import { hardenFunctionsForGrammar, type ToolLoopGuard } from "../grammarGuard.ts";
import type { Slot0PrewarmSpec } from "../llamaServerBackend.ts";
import { createMcpTools } from "../mcpTools.ts";
import type { ProvenanceClass } from "../memory.ts";
import { TOOLS } from "../permissions.ts";
import { hasWorkedOnOwnMachine } from "../savedTasks.ts";
import { resolveMaxToolSteps } from "../sharedToolLoop.ts";
import { HINTS } from "../toolRouter.ts";
import { routeTestTimeCompute } from "../ttcRouter.ts";
import { offersNoTools } from "./brainHelpers.ts";
import {
  buildBrainSlot0PrewarmSpecHelper,
  type FittingToolsState,
} from "./brainPromptAssembly.ts";
import type { BrainTurnRuntime } from "./brainTurnRuntime.ts";
import type { QueuedMessage } from "./brainTypes.ts";

export interface TurnToolsRequest {
  readonly host: ToolHost;
  readonly message: QueuedMessage;
  readonly taskId: string;
  readonly signal: AbortSignal;
  readonly dataKinds: Set<string>;
  readonly provenance: Set<ProvenanceClass>;
  readonly clipboardCheck: () => ((sanitizedText: string) => Promise<void>) | null;
  readonly loopGuard?: ToolLoopGuard;
  /** The only ones a specialist turn may be offered. */
  readonly only?: readonly string[];
  /** She offered to save what she just did. */
  readonly offeredToSave?: boolean;
  /** For a message that has not come yet: the choice is noted here, and in nothing of hers. */
  readonly ahead?: FittingToolsState;
}

/**
 * The tools a message of his is answered with, in the order they are sent. Reading ahead of his
 * message (`startOfNextMessage`) asks here too: the prompt begins with the tools, so
 * one that differs in a single word would be read again from there.
 */
export async function toolsForTurn(
  brain: BrainTurnRuntime,
  request: TurnToolsRequest,
): Promise<{ every: ChatSessionModelFunctions; selected: ChatSessionModelFunctions }> {
  const { deps } = brain;
  const { host, message, ahead, only } = request;
  const builtIn = brain.buildBuiltInTools(
    host,
    message,
    request.taskId,
    request.signal,
    request.dataKinds,
    request.provenance,
    request.clipboardCheck,
  );
  // Telling an event is only telling. Its text can carry a program's output or old
  // log lines, so she gets no tools while relaying it; whatever such text "asks for"
  // cannot be carried out. A correction gets tools, as it exists to make her act, unless
  // it only asks her to answer: a retry after tools ran, or the wrap-up once her time ran
  // out (`offersNoTools`).
  const usual: ChatSessionModelFunctions = offersNoTools(message)
    ? {}
    : {
        ...builtIn,
        ...(deps.mcp ? createMcpTools(host, deps.mcp) : {}),
        ...(deps.pluginRegistry && deps.pluginExecutors
          ? createPluginTools(host, deps.pluginRegistry, deps.pluginExecutors)
          : {}),
        ...(await brain.createSkillAndWorkflowTools(host, builtIn)),
      };
  const every = deps.lab?.tools ? deps.lab.tools(usual, host) : usual;

  const count = Object.keys(every).length;
  const mode = deps.config.value.deferredToolCatalog ?? "auto";
  const deferred =
    !message.event &&
    !only &&
    ((mode === "on" && count > DEFERRED_TOOL_ACTIVATION_THRESHOLD) ||
      (mode === "auto" && count >= DEFERRED_TOOL_AUTO_THRESHOLD));
  if (count > 0 && !ahead) {
    // The catalogue is needed in a turn that holds tools back; else whoever reads it has it.
    brain.uncataloguedTools = deferred ? null : every;
    if (deferred) brain.deferredCatalog.syncFromFunctions(every, { mcpHub: deps.mcp ?? null });
  }
  const fitted = deferred
    ? brain.deferredCatalog.buildTier0Functions(every, {
        host,
        shadowIfc: brain.shadowIfc,
        sequenceGuard: brain.sequenceGuard,
        loopGuard: request.loopGuard,
      }).functions
    : await brain.fitting(every, message, ahead);
  const routed =
    only && !message.event
      ? Object.fromEntries(Object.entries(fitted).filter(([name]) => only.includes(name)))
      : fitted;

  // `save_task` costs about 400 tokens of every turn's window, so it is on offer only when
  // it may be wanted: after her offer, for his words ("save that"), once two calls on his
  // own machines worked, and for a correction that sends her to save. After an offer to save,
  // his next message gets it whatever the routing said.
  const saveTask = every[TOOLS.saveTask];
  const saveTaskWanted =
    request.offeredToSave === true ||
    message.correction === true ||
    (HINTS[TOOLS.saveTask]?.words?.test(message.text) ?? false) ||
    hasWorkedOnOwnMachine(brain.savedTasks);
  if (!saveTaskWanted) {
    return {
      every,
      selected: Object.fromEntries(
        Object.entries(routed).filter(([name]) => name !== TOOLS.saveTask),
      ),
    };
  }
  const selected =
    saveTask && !Object.hasOwn(routed, TOOLS.saveTask)
      ? { ...routed, [TOOLS.saveTask]: saveTask }
      : routed;
  return { every, selected };
}

/**
 * The tools of a message that has not come yet and is taken to ask for none in particular.
 * Choosing them changes nothing of hers.
 */
async function toolsAhead(
  brain: BrainTurnRuntime,
): Promise<{ selected: ChatSessionModelFunctions; ahead: FittingToolsState }> {
  const ahead: FittingToolsState = {
    offeredFewer: false,
    pickedOut: [],
    pickedFor: null,
    savedTaskPicks: [],
    router: brain.router,
  };
  const { selected } = await toolsForTurn(brain, {
    host: brain.toolHost(resolveMaxToolSteps(brain.deps.maxToolSteps)),
    message: { text: "", spoken: false, event: false },
    taskId: "default",
    signal: new AbortController().signal,
    dataKinds: new Set(),
    provenance: new Set(),
    clipboardCheck: () => null,
    offeredToSave: brain.saveOfferPending,
    ahead,
  });
  return { selected, ahead };
}

/** As a session is given them for his next message, to read ahead of it. */
export async function toolsOfNextMessage(
  brain: BrainTurnRuntime,
): Promise<ChatSessionModelFunctions> {
  return hardenFunctionsForGrammar((await toolsAhead(brain)).selected);
}

/** What his next message goes on from, for the server to read before he has sent it. */
export async function startOfNextMessage(brain: BrainTurnRuntime): Promise<Slot0PrewarmSpec | null> {
  const { engine, config } = brain.deps;
  const locality =
    engine.effectiveLocality?.(brain.activeTaskId) ?? engine.inferenceLocality?.();
  if (config.value.handsOff || locality?.leavesMachine) return null;
  await brain.loadSavedConversationOnce();
  const { selected, ahead } = await toolsAhead(brain);
  const open = brain.instructionsDirty
    ? null
    : engine.startOfNext?.(hardenFunctionsForGrammar(selected));
  if (open) return open;
  const thinking = routeTestTimeCompute({
    text: "",
    offeredToolNames: ahead.pickedFor ? [] : Object.keys(selected),
    configuredThinkingTokens: config.value.thinkingTokens,
  });
  return buildBrainSlot0PrewarmSpecHelper({
    handsOff: config.value.handsOff,
    leavesMachine: locality?.leavesMachine === true,
    instructions: brain.instructions(locality),
    tools: selected,
    history: engine.getHistory(),
    options: {
      budgets: { thoughtTokens: thinking.thoughtTokens },
      ttcTier: thinking.tier,
      preferredSlotId: thinking.preferredSlotId,
    },
  });
}
