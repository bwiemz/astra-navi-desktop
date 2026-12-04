import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MLX_MODELS } from "../src/core/mlxEngine.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * README (intro): local inference includes MLX over loopback. This binds a task to the
 * daemon's own `MlxAdapter` through the `model.bindTask` RPC and sends a chat turn through
 * the daemon. The MLX server is a stand-in on 127.0.0.1 that speaks the
 * `mlx_lm.server` streaming API; no Apple hardware is involved.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

interface SeenRequest {
  path: string;
  body: string;
}

function sse(content: string): string {
  const chunk = { choices: [{ delta: { content } }] };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

/** A loopback stand-in for `mlx_lm.server`, recording what it was sent. */
async function startFakeMlxServer(): Promise<{ baseUrl: string; seen: SeenRequest[] }> {
  const seen: SeenRequest[] = [];
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      seen.push({ path: req.url ?? "", body });
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: MLX_MODELS.large.repoId }] }));
        return;
      }
      // The follow-through check asks for a JSON score; everything else gets a reply.
      const reply = body.includes("Reply ONLY with JSON")
        ? '{"claimed": 0.0}'
        : "[[neutral]] Hello from the MLX server.";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, seen };
}

describe("MLX over loopback through AstraDaemon", () => {
  it("answers a chat turn from a loopback MLX server bound through the daemon, and refuses a LAN one", async () => {
    const mlx = await startFakeMlxServer();
    const dir = await mkdtemp(join(tmpdir(), "astra-mlx-route-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
    const rpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`no RPC handler for ${method}`);
      return handler(params, ctx);
    };

    // A server elsewhere on the network is not local inference.
    await expect(
      rpc("model.bindTask", {
        taskId: "default",
        provider: "mlx",
        modelId: MLX_MODELS.large.repoId,
        baseUrl: "http://192.168.1.50:8080",
      }),
    ).rejects.toThrow(/non-loopback MLX/i);
    expect(daemon.getConfigStore().value.routing.bindings["default"]).toBeUndefined();

    await rpc("model.bindTask", {
      taskId: "default",
      provider: "mlx",
      modelId: MLX_MODELS.large.repoId,
      baseUrl: mlx.baseUrl,
    });
    const locality = daemon.getEffectiveInferenceLocality();
    expect(locality.provider).toBe("mlx");
    expect(locality.leavesMachine).toBe(false);

    const result = await daemon.sendChat({ taskId: "default", text: "Hello over MLX, please." });

    expect(result.reply).toContain("Hello from the MLX server.");
    const turn = mlx.seen.find((req) => req.body.includes("Hello over MLX, please."));
    expect(turn?.path).toBe("/v1/chat/completions");
    expect(JSON.parse(turn?.body ?? "{}")).toMatchObject({
      model: MLX_MODELS.large.repoId,
      stream: true,
    });
  });
});
