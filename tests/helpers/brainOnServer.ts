import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import type { Brain, BrainDeps } from "../../src/core/brain.ts";
import type { ChatSessionLike } from "../../src/core/openaiBackend.ts";
import { serveManaged, type ServerStandIn, type StandInOptions } from "./managedServerStandIn.ts";
import { scriptedBrain } from "./scriptedBrain.ts";

type ConfigChange = Parameters<Awaited<ReturnType<typeof scriptedBrain>>["config"]["update"]>[0];

type NextTools = NonNullable<Parameters<NonNullable<ChatSessionLike["startOfNext"]>>[0]>;

type LabTools = NonNullable<NonNullable<BrainDeps["lab"]>["tools"]>;

/** For `lab.tools`: her own tools with `count` small ones more, and those given. */
export const withMoreTools =
  (count: number, others: Record<string, unknown> = {}): LabTools =>
  (tools) => {
    const small = Array.from({ length: count }, (_, at) => [
      `gadget_${at}`,
      {
        description: `Turns gadget ${at} on or off.`,
        params: { type: "object", properties: {} },
        handler: () => "",
      },
    ]);
    return { ...tools, ...Object.fromEntries(small), ...others } as typeof tools;
  };

export interface BrainOnServer extends ServerStandIn {
  brain: Brain;
  /** Sends her a message and waits for the end of her turn. */
  say: (words: string) => Promise<void>;
}

/** Her whole brain on the managed server, whose requests are kept in `sent`. */
export async function brainOnServer(
  options: {
    modelId?: string;
    /** The conversation of last time, as her disk would hold it. */
    saved?: ChatHistoryItem[];
    deps?: Partial<BrainDeps>;
    /** How the server behaves. */
    server?: Omit<StandInOptions, "modelId" | "server">;
    config?: ConfigChange;
    /** Has her tidy the conversation and read it ahead after a reply, as she does in the app. */
    idleWork?: boolean;
  } = {},
): Promise<BrainOnServer> {
  const { modelId = "Qwen3.5-9B-Q4_K_M", saved = [] } = options;
  let brain: Brain | null = null;
  const server = await serveManaged({
    modelId,
    ...options.server,
    server: { slot0PrewarmProvider: async () => (await brain?.buildPrewarmPrefixSpec()) ?? null },
  });
  let session: ChatSessionLike | null = null;
  let instructions = "";
  let kept = saved;
  const dir = await mkdtemp(join(tmpdir(), "astra-brain-on-server-"));
  const { config, ...rig } = await scriptedBrain(dir, {
    locality: {
      provider: "local-llama",
      scope: "local-loopback",
      host: "127.0.0.1",
      leavesMachine: false,
      label: "Here",
    },
    engine: {
      session: async (system: string) => {
        if (session) return session;
        instructions = system;
        session = server.backend.createSession({ taskId: "chat", modelId, systemPrompt: system });
        session.setChatHistory([{ type: "system", text: system }, ...kept]);
        return session;
      },
      getHistory: () => session?.getChatHistory().filter((item) => item.type !== "system") ?? kept,
      setHistory: (items: ChatHistoryItem[]) => {
        // Nothing is saved on disk here; what the test says was saved stays.
        if (session) session.setChatHistory([{ type: "system", text: instructions }, ...items]);
        else if (items.length > 0) kept = items;
      },
      startOfNext: (tools?: NextTools) => session?.startOfNext?.(tools) ?? null,
      ...(options.idleWork
        ? {
            meter: () => session?.meter?.() ?? null,
            readAhead: async (signal?: AbortSignal, tools?: () => Promise<NextTools>) =>
              (await session?.readAhead?.(signal, tools)) ?? false,
          }
        : {}),
    },
    deps: options.deps,
  });
  if (options.config) await config.update(options.config);
  const { brain: made } = rig;
  brain = made;
  return {
    ...server,
    brain: made,
    say: async (words) => {
      made.send(words);
      await made.whenIdle();
    },
    close: async () => {
      await made.dispose();
      await config.whenSaved();
      await rm(dir, { recursive: true, force: true });
      await server.close();
    },
  };
}
