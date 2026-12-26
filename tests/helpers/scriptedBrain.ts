import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { expect, vi } from "vitest";
import type { ActionLog } from "../../src/core/actionLog.ts";
import type { ToolHost } from "../../src/core/agentTools.ts";
import { Brain, type BrainDeps } from "../../src/core/brain.ts";
import { ConfigStore } from "../../src/core/config.ts";
import type { SemanticContextPulse } from "../../src/core/contextPulse.ts";
import type { LocalEngine } from "../../src/core/engine.ts";
import type { EnvironmentFacts } from "../../src/core/environment.ts";
import type { HoldTimers } from "../../src/core/talkOverHold.ts";
import { MemoryStore } from "../../src/core/memory.ts";
import type {
  BeforeModelStepContext,
  BeforeModelStepHook,
  BeforeModelStepResult,
  RepeatedCallRules,
} from "../../src/core/openaiBackend.ts";
import type { ChatSessionModelFunctions } from "../../src/core/toolFunction.ts";
import type { TurnTrace } from "../../src/core/trace.ts";
import type { TurnHookPipeline } from "../../src/core/turnHooks.ts";
import { DEFAULT_TURN_BUDGETS } from "../../src/core/turnBudget.ts";
import type { BrainEvent, InferenceLocalityView } from "../../src/shared/ipc.ts";

/*
 * A copy of `rig()` in `tests/turnBudgetBrain.test.ts`: a brain whose model says whatever the
 * test scripts, and whose clock the test holds. It also takes the hold's timers.
 */

export interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<string> }>;
  say(words: string): void;
  /** The signal the prompt was given: only the prompt's, never the turn's own. */
  signal: AbortSignal;
  /** Whether that signal was already aborted when the prompt began. */
  abortedAtStart: boolean;
  /** What the brain tells a session whose model can change partway about calls that already ran. */
  repeatedCalls: RepeatedCallRules | undefined;
  /** Asks the brain's step check about one model step, as a backend does before each request. */
  step(ctx: BeforeModelStepContext): Promise<BeforeModelStepResult | undefined>;
}

/** What the fake session throws to unwind a script once the session has stopped the prompt. */
class PromptStopped extends Error {}

export interface Audited {
  tool: string;
  outcome: string;
}

export interface ScriptedBrain {
  brain: Brain;
  /** Her settings: a test that changes them awaits `whenSaved()` before its folder goes. */
  config: ConfigStore;
  prompts: Prompted[];
  events: BrainEvent[];
  audited: Audited[];
  traces: TurnTrace[];
  hosts: ToolHost[];
  clock: { t: number };
  script: { reply(prompt: Prompted, turn: number): Promise<void> | void };
  memory: MemoryStore;
  /** The task id of each `setActiveTask` call the engine was given, in order. */
  activeTasks: string[];
  /** The conversation the engine holds, with `history: true`; empty and unused otherwise. */
  history: ChatHistoryItem[];
}

/** What each brain made in the running test emitted, and what its scripts threw. */
const watched: { events: BrainEvent[]; thrown: unknown[] }[] = [];

/** For `afterEach`: a failed expect inside a script is caught by the turn it ran in, and only shows here. */
export function expectNoThrownErrors(): void {
  for (const { events, thrown } of watched.splice(0)) {
    expect(thrown).toEqual([]);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
  }
}

export async function scriptedBrain(
  dir: string,
  options: {
    budgets?: boolean;
    holdTimers?: HoldTimers;
    maxToolSteps?: number;
    /** Changes the tools each segment is offered: a stand-in for a tool, say. */
    tools?: (functions: ChatSessionModelFunctions, host: ToolHost) => ChatSessionModelFunctions;
    contextPulse?: SemanticContextPulse;
    /** Runs on each event she emits, after it is kept: throwing here makes the emit throw. */
    onEmit?: (event: BrainEvent) => void;
    /** The engine's turn hooks: none by default. */
    hooks?: TurnHookPipeline;
    /**
     * The engine keeps the conversation as node-llama-cpp's session does: each prompt adds his
     * item as sent and her reply after it, even when the prompt is stopped or fails.
     */
    history?: boolean;
    /** Where the engine says her model runs; none known by default. */
    locality?: InferenceLocalityView;
    /**
     * The step telemetry each prompt reports before its script runs (its token logprobs, say), as
     * the managed llama-server does through `onStepTelemetry`; none by default.
     */
    stepTelemetry?: () => Record<string, unknown> | null;
    /** More of the engine (a side question, where it would go...); stand-ins answer nothing. */
    engine?: Record<string, unknown>;
    /** More of the brain's deps (a learner, an archive, a span verifier...). */
    deps?: Partial<Omit<BrainDeps, "config" | "memory" | "environment" | "engine" | "emit">>;
  } = {},
): Promise<ScriptedBrain> {
  const budgets = options.budgets ?? true;
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const prompts: Prompted[] = [];
  const events: BrainEvent[] = [];
  const audited: Audited[] = [];
  const traces: TurnTrace[] = [];
  const hosts: ToolHost[] = [];
  const activeTasks: string[] = [];
  const history: ChatHistoryItem[] = [];
  const clock = { t: 1_000 };
  const thrown: unknown[] = [];
  watched.push({ events, thrown });
  const script: { reply(prompt: Prompted, turn: number): Promise<void> | void } = {
    reply: () => undefined,
  };
  // As node-llama-cpp's LlamaChatSession (3.22.3) does when the signal is aborted inside a
  // function handler with stopOnAbortSignal: the call's result is dropped, the prompt
  // resolves with the partial text, and nothing throws (LlamaChatSession.js:206-259).
  // Without stopOnAbortSignal it throws instead, and so does this.
  const session = {
    prompt: async (
      text: string,
      opts: {
        functions: Prompted["functions"];
        onTextChunk(chunk: string): void;
        signal: AbortSignal;
        stopOnAbortSignal?: boolean;
        beforeModelStep?: BeforeModelStepHook;
        repeatedCalls?: RepeatedCallRules;
        onStepTelemetry?: (telemetry: Record<string, unknown>) => void;
      },
    ): Promise<string> => {
      const functions: Prompted["functions"] = {};
      for (const [name, found] of Object.entries(opts.functions)) {
        functions[name] = {
          handler: async (input) => {
            const result = await found.handler(input);
            if (opts.signal.aborted) {
              if (opts.stopOnAbortSignal !== true) throw new Error("The prompt was aborted.");
              throw new PromptStopped();
            }
            return result;
          },
        };
      }
      let said = "";
      const prompt = {
        text,
        functions,
        say: (words: string) => {
          said += words;
          opts.onTextChunk(words);
        },
        signal: opts.signal,
        abortedAtStart: opts.signal.aborted,
        repeatedCalls: opts.repeatedCalls,
        step: async (ctx: BeforeModelStepContext) =>
          (await opts.beforeModelStep?.(ctx)) ?? undefined,
      };
      prompts.push(prompt);
      const telemetry = options.stepTelemetry?.() ?? null;
      if (telemetry !== null) opts.onStepTelemetry?.(telemetry);
      if (options.history) history.push({ type: "user", text });
      try {
        await script.reply(prompt, prompts.length);
      } catch (error) {
        if (!(error instanceof PromptStopped)) {
          thrown.push(error);
          throw error;
        }
      } finally {
        if (options.history) history.push({ type: "model", response: [said] });
      }
      return "";
    },
    decide: vi.fn(() => Promise.resolve({ claimed: { value: 0.09 } })),
  };
  const engine = new Proxy(
    {
      getHistory: () => (options.history ? [...history] : []),
      setHistory: (items: ChatHistoryItem[]) => {
        if (options.history) history.splice(0, history.length, ...items);
      },
      session: () => Promise.resolve(session),
      meter: () => null,
      brainInfo: () =>
        Promise.resolve({ label: "Test brain", fileName: null, onDisk: true, loaded: true }),
      setActiveTask: (taskId: string) => {
        activeTasks.push(taskId);
      },
      ...(options.hooks ? { hooks: () => options.hooks } : {}),
      ...(options.locality
        ? { inferenceLocality: () => options.locality, effectiveLocality: () => options.locality }
        : {}),
      ...options.engine,
    } as Record<string, unknown>,
    {
      get: (target, key: string) =>
        key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
    },
  );
  const environment: EnvironmentFacts = {
    userName: "tester",
    home: dir,
    workspace: join(dir, "workspace"),
    osName: "Linux",
    desktop: "KDE Plasma",
    commands: new Set(),
  };
  const actions = {
    add: (entry: Audited) => audited.push({ tool: entry.tool, outcome: entry.outcome }),
  } as unknown as ActionLog;
  const memory = new MemoryStore(join(dir, "memory.json"));
  const brain = new Brain({
    config,
    memory,
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile: join(dir, "conversation.json"),
    emit: (event) => {
      events.push(event);
      options.onEmit?.(event);
    },
    actions,
    onTrace: (trace) => traces.push(trace),
    ...(options.maxToolSteps !== undefined ? { maxToolSteps: options.maxToolSteps } : {}),
    ...(options.holdTimers ? { holdTimers: options.holdTimers } : {}),
    ...(options.contextPulse ? { contextPulse: options.contextPulse } : {}),
    lab: {
      tools: (functions, host) => {
        hosts.push(host);
        return options.tools ? options.tools(functions, host) : functions;
      },
    },
    // The clock is given with or without budgets: a budget given by default would otherwise
    // run on the real clock, which the test's jumps never reach, and pass unseen.
    budgetClock: { now: () => clock.t, wallNow: () => clock.t },
    ...(budgets ? { turnBudgets: DEFAULT_TURN_BUDGETS } : {}),
    ...options.deps,
  });
  return {
    brain,
    config,
    prompts,
    events,
    audited,
    traces,
    hosts,
    clock,
    script,
    memory,
    activeTasks,
    history,
  };
}
