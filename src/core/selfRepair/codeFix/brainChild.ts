/**
 * The fix brain's own process. Run from source under Node's type stripping: `node brainChild.ts
 * <model.gguf>`. It loads one model and answers JSON lines on stdin and stdout:
 *   request `{ id, system, user, schema, maxTokens }`, reply `{ id, text }` or `{ id, error }`,
 *   and `{ id, cancel: true }` stops that request, which then gets no reply.
 * Erasable TypeScript only, and no imports that reach Electron or the daemon. node-llama-cpp is
 * loaded lazily, and only when this file is the program being run, never when a test imports it.
 */
import { createInterface } from "node:readline";

/** What the child needs from a model: one JSON answer under a schema. Hides node-llama-cpp. */
export interface ChildModel {
  complete(req: {
    system: string;
    user: string;
    schema: Record<string, unknown>;
    maxTokens: number;
    signal: AbortSignal;
  }): Promise<string>;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Handles one input line and returns the reply line to write, or "" when there is nothing to say
 * (a cancel, or a request that was cancelled). `controllers` ties each running id to its abort.
 */
export async function handleRequest(
  model: ChildModel,
  line: string,
  controllers: Map<string, AbortController> = new Map(),
): Promise<string> {
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("not an object");
    parsed = value as Record<string, unknown>;
  } catch {
    return JSON.stringify({ id: null, error: "bad request: not a JSON object" });
  }
  const id = typeof parsed.id === "string" ? parsed.id : null;
  if (id === null) return JSON.stringify({ id: null, error: "bad request: no id" });
  if (parsed.cancel === true) {
    controllers.get(id)?.abort();
    return "";
  }
  const { system, user, schema, maxTokens } = parsed;
  if (
    typeof system !== "string" ||
    typeof user !== "string" ||
    typeof schema !== "object" ||
    schema === null ||
    typeof maxTokens !== "number"
  ) {
    return JSON.stringify({ id, error: "bad request: wrong fields" });
  }
  const controller = new AbortController();
  controllers.set(id, controller);
  try {
    const text = await model.complete({
      system,
      user,
      schema: schema as Record<string, unknown>,
      maxTokens,
      signal: controller.signal,
    });
    return controller.signal.aborted ? "" : JSON.stringify({ id, text });
  } catch (err) {
    return controller.signal.aborted ? "" : JSON.stringify({ id, error: describeError(err) });
  } finally {
    controllers.delete(id);
  }
}

const CONTEXT_TOKENS = 16_384;

async function loadModel(modelPath: string): Promise<ChildModel> {
  const { getLlama, LlamaChatSession } = await import("node-llama-cpp");
  const llama = await getLlama();
  const model = await llama.loadModel({ modelPath });
  const context = await model.createContext({ contextSize: CONTEXT_TOKENS });
  // One request at a time through the one context.
  let turn: Promise<unknown> = Promise.resolve();
  return {
    complete(req) {
      const run = turn.then(async () => {
        if (req.signal.aborted) throw new Error("cancelled");
        const grammar = await llama.createGrammarForJsonSchema(req.schema as never);
        const sequence = context.getSequence();
        const session = new LlamaChatSession({
          contextSequence: sequence,
          systemPrompt: req.system,
        });
        try {
          return await session.prompt(req.user, {
            grammar,
            maxTokens: req.maxTokens,
            signal: req.signal,
          });
        } finally {
          session.dispose();
          sequence.dispose();
        }
      });
      turn = run.catch(() => undefined);
      return run;
    },
  };
}

async function main(modelPath: string): Promise<void> {
  const model = await loadModel(modelPath);
  const controllers = new Map<string, AbortController>();
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    void handleRequest(model, line, controllers).then((reply) => {
      if (reply) process.stdout.write(`${reply}\n`);
    });
  });
  rl.on("close", () => process.exit(0));
}

// `import.meta.main` (Node 24) is true only for the program being run, and survives symlinked
// paths where comparing argv[1] with import.meta.url does not. Only when run as the program: a test importing this file must neither load a model nor read stdin.
if (import.meta.main) {
  const modelPath = process.argv[2];
  if (!modelPath) {
    process.stderr.write("usage: brainChild.ts <model.gguf>\n");
    process.exit(2);
  }
  main(modelPath).catch((err: unknown) => {
    process.stderr.write(`fix brain failed to start: ${describeError(err)}\n`);
    process.exit(1);
  });
}
