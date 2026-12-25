import type { ChatHistoryItem } from "node-llama-cpp";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../../src/core/openaiBackend.ts";
import type { AstraDaemon } from "../../src/daemon/runtime.ts";

/** A tool call the stand-in model makes: the tool's name and its parameters. */
export interface ScriptedCall {
  name: string;
  params: object;
}

/**
 * A local stand-in model that calls the brain's real tools through the functions its turn
 * offers, as the local model does, and keeps what they returned in its history.
 * `script` says which tools a message makes it call.
 */
export class ScriptedLocalSession implements ChatSessionLike {
  private history: ChatHistoryItem[];
  private readonly script: (text: string) => ScriptedCall[];
  private readonly results: string[];
  constructor(systemPrompt: string, script: (text: string) => ScriptedCall[], results: string[]) {
    this.history = [{ type: "system", text: systemPrompt }];
    this.script = script;
    this.results = results;
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    const response: Extract<ChatHistoryItem, { type: "model" }>["response"] = [];
    for (const call of this.script(text)) {
      const fn = options?.functions?.[call.name];
      const raw: unknown = fn ? await fn.handler(call.params as never) : `no tool ${call.name}`;
      const result = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
      this.results.push(result);
      response.push({ type: "functionCall", name: call.name, params: call.params, result });
    }
    const reply = "[[neutral]] LOCAL-REPLY done.";
    options?.onTextChunk?.(reply);
    response.push(reply);
    this.history.push({ type: "user", text }, { type: "model", response });
    return reply;
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

/** The parts of the daemon's real `LocalEngine` a test replaces or watches. */
export interface ScriptableEngine {
  nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
  apartLocalSession: (instructions: string) => Promise<ChatSessionLike>;
  sideQuestion: (instructions: string, text: string) => Promise<string | null>;
  isDownloaded: () => Promise<boolean>;
  hasLocalModelSync: () => boolean;
  markSessionLocalOnly: () => void;
}

/**
 * Puts the scripted stand-in in place of the daemon's local model (loading the real one
 * would use the graphics card), so a turn sent through the daemon runs the brain's real
 * tools. Returns what each tool call returned, in order, and the engine.
 */
export function useScriptedLocalModel(
  daemon: AstraDaemon,
  script: (text: string) => ScriptedCall[],
): { toolResults: string[]; engine: ScriptableEngine } {
  const toolResults: string[] = [];
  const real = daemon.getEngine();
  if (!real) throw new Error("Expected the daemon's LocalEngine");
  const engine = real as unknown as ScriptableEngine;
  const scripted = (systemPrompt: string): Promise<ChatSessionLike> =>
    Promise.resolve(new ScriptedLocalSession(systemPrompt, script, toolResults));
  engine.nativeLocalSession = scripted;
  engine.apartLocalSession = scripted;
  engine.sideQuestion = () =>
    Promise.resolve(
      JSON.stringify({
        summary: "A summary.",
        keyPoints: [],
        containsSuspiciousInstructions: false,
      }),
    );
  // The stand-in is the local model, so it is "here": the router may keep a turn on it.
  engine.isDownloaded = () => Promise.resolve(true);
  engine.hasLocalModelSync = () => true;
  return { toolResults, engine };
}
