import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  type ManagedLlamaServerBackendOptions,
} from "../../src/core/llamaServerBackend.ts";

/** A chat request as the server gets it. */
export interface SentChat {
  id_slot: number;
  cache_prompt: boolean;
  max_tokens: number;
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
  tool_choice?: string;
  chat_template_kwargs?: { enable_thinking?: boolean; reasoning_effort?: string };
}

export interface ServerStandIn {
  backend: ManagedLlamaServerBackend;
  /** The chat requests it answered, oldest first. */
  sent: SentChat[];
  /** How large the requests were that it refused as too large for its context. */
  refused: number[];
  /** How often a server was started. */
  starts: () => number;
  close: () => Promise<void>;
}

const HELP =
  "-c --ctx-size -np --parallel -kvu --kv-unified --no-cache-idle-slots --cache-ram --jinja --reasoning-budget --ctx-checkpoints";

export interface StandInOptions {
  modelId?: string;
  contextSize?: number;
  answer?: (body: SentChat) => Record<string, unknown>;
  count?: (body: SentChat) => number;
  /** What /tokenize counts for a text; without it the server has no such address. */
  countText?: (text: string) => number;
  /** Waited for before a chat request is answered. */
  before?: (body: SentChat, signal: AbortSignal | undefined) => Promise<void>;
  cacheRamMb?: number;
  server?: Partial<ManagedLlamaServerBackendOptions>;
}

/**
 * The managed backend over a server that answers every chat request at once. It says what each
 * came to (`count`, 11,000 tokens when not given) and refuses what is over the context.
 */
export async function serveManaged(options: StandInOptions = {}): Promise<ServerStandIn> {
  const { modelId = "Qwen3.5-9B-Q4_K_M", contextSize = 16_384 } = options;
  const dir = await mkdtemp(join(tmpdir(), "astra-managed-server-"));
  const modelPath = join(dir, `${modelId}.gguf`);
  await writeFile(modelPath, "GGUF");
  const sent: SentChat[] = [];
  const refused: number[] = [];
  let started = 0;
  const spawn = (): ChildProcess => {
    started += 1;
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      stderr: Object.assign(new EventEmitter(), { setEncoding: () => undefined }),
      kill() {
        queueMicrotask(() => child.emit("exit", 0, null));
        return true;
      },
    });
    return child as unknown as ChildProcess;
  };
  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });
  const backend = new ManagedLlamaServerBackend({
    config: {
      enabled: true,
      binaryPath: process.execPath,
      modelPath,
      modelId,
      contextSize,
      cacheRamMb: options.cacheRamMb,
    },
    allocatePort: async () => 19_801,
    probeCapabilities: async (bin) => parseLlamaServerHelpOutput(HELP, bin, 1),
    spawnImpl: spawn,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/health")) return json({ status: "ok" });
      const body = JSON.parse(String(init?.body ?? "{}")) as SentChat & { content?: string };
      if (url.endsWith("/tokenize") && options.countText) {
        return json({ tokens: Array<number>(options.countText(body.content ?? "")).fill(1) });
      }
      if (!url.endsWith("/v1/chat/completions")) return new Response("", { status: 404 });
      const tokens = options.count?.(body) ?? 11_000;
      if (tokens >= contextSize) {
        refused.push(tokens);
        const message = `request (${tokens} tokens) exceeds the available context size (${contextSize} tokens), try increasing it`;
        return json({ error: { code: 400, message, type: "exceed_context_size_error" } }, 400);
      }
      sent.push(body);
      await options.before?.(body, init?.signal ?? undefined);
      return json({
        choices: [
          { message: { content: "Fine." }, finish_reason: "stop", ...options.answer?.(body) },
        ],
        timings: { cache_n: 0, prompt_n: tokens, predicted_n: 20 },
      });
    },
    ...options.server,
  });
  return {
    backend,
    sent,
    refused,
    starts: () => started,
    close: async () => {
      await backend.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
