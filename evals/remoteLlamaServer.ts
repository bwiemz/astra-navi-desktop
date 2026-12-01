import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { buildLlamaServerEnv, findLlamaServerBinary } from "../src/core/visionSidecar.ts";

/**
 * Ephemeral loopback `llama-server` helper for the `remote` OpenAI-compatible parity eval
 * category and `scripts/eval.ts --backend openai`.
 *
 * Spawns `llama-server` strictly on `127.0.0.1` with a random per-run bearer token serving
 * the exact same GGUF checkpoint as local `node-llama-cpp` so remote backend parity can be
 * measured on real hardware with zero external API dependencies.
 */

export interface LoopbackLlamaServerOptions {
  modelPath: string;
  contextSize: number;
  thinkingTokens: number;
  gpuLayers?: number;
  binaryPath?: string;
  startupTimeoutMs?: number;
}

export interface RunningLoopbackLlamaServer {
  baseUrl: string;
  model: string;
  apiKey: string;
  port: number;
  stop(): Promise<void>;
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate loopback port for llama-server.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(
  origin: string,
  apiKey: string,
  child: ChildProcess,
  stderrTail: () => string,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `llama-server exited early (code ${child.exitCode}): ${stderrTail().slice(-600)}`,
      );
    }
    try {
      const health = await fetch(`${origin}/health`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(2000),
      });
      if (health.ok) {
        const modelsRes = await fetch(`${origin}/v1/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(3000),
        });
        if (modelsRes.ok) {
          const payload = (await modelsRes.json()) as { data?: { id?: string }[] };
          const modelId = payload.data?.[0]?.id?.trim();
          if (modelId) return modelId;
        }
        return "local-gguf";
      }
    } catch {
      // Server still booting; retry shortly.
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(
    `Timed out waiting ${Math.round(timeoutMs / 1000)}s for loopback llama-server: ${stderrTail().slice(-600)}`,
  );
}

export async function startLoopbackLlamaServer(
  options: LoopbackLlamaServerOptions,
): Promise<RunningLoopbackLlamaServer> {
  const binary = findLlamaServerBinary(options.binaryPath, [
    "/usr/local/lib/ollama",
    "/usr/lib/ollama",
  ]);
  if (!binary) {
    throw new Error(
      "Could not locate `llama-server` binary (checked PATH, /usr/lib/ollama, /usr/local/lib/ollama, and ASTRA_NAVI_LLAMA_SERVER).",
    );
  }
  const port = await allocateLoopbackPort();
  const apiKey = randomBytes(18).toString("hex");
  const gpuLayers = options.gpuLayers ?? 99;
  const args = [
    "--model",
    options.modelPath,
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--api-key",
    apiKey,
    "--ctx-size",
    String(options.contextSize),
    "-ngl",
    String(gpuLayers),
    "--jinja",
    "--reasoning-budget",
    String(options.thinkingTokens),
  ];

  const child = spawn(binary, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: buildLlamaServerEnv(binary, gpuLayers),
  });
  let stderr = "";
  const appendStderr = (chunk: Buffer): void => {
    stderr = (stderr + chunk.toString("utf8")).slice(-4096);
  };
  child.stderr?.on("data", appendStderr);
  child.stdout?.on("data", appendStderr);

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  };

  const origin = `http://127.0.0.1:${port}`;
  try {
    const model = await waitForHealth(
      origin,
      apiKey,
      child,
      () => stderr,
      options.startupTimeoutMs ?? 90_000,
    );
    return {
      baseUrl: `${origin}/v1`,
      model,
      apiKey,
      port,
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}
