import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openAiSideQuestion, probeOpenAiModels } from "../src/core/openaiBackend.ts";
import { AnthropicAdapter } from "../src/core/providers/anthropic.ts";
import { GeminiAdapter } from "../src/core/providers/gemini.ts";
import { OpenAiAdapter } from "../src/core/providers/openai.ts";

/**
 * A provider key goes to the address it was configured for and nowhere else. `fetch` drops
 * `Authorization` when a redirect leaves the origin, but not Anthropic's `x-api-key` or
 * Gemini's `x-goog-api-key`, and the prompt goes along either way: so no provider call
 * follows a redirect. Real servers on 127.0.0.1 and the real `fetch`, nothing injected.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

function listenOnLoopback(server: Server): Promise<number> {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.closeAllConnections();
    server.close(() => resolveClose());
  });
}

describe("a provider key does not follow a redirect", () => {
  /**
   * Real servers and the real `fetch`: the provider's address answers every request with a
   * 307 to a second server on another port, which records whatever reaches it.
   */
  async function redirectingProvider(): Promise<{
    origin: string;
    reachedElsewhere: IncomingHttpHeaders[];
  }> {
    const reachedElsewhere: IncomingHttpHeaders[] = [];
    const elsewhere = createServer((req, res) => {
      reachedElsewhere.push(req.headers);
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const elsewherePort = await listenOnLoopback(elsewhere);
    const provider = createServer((req, res) => {
      req.resume();
      res.writeHead(307, { location: `http://127.0.0.1:${elsewherePort}${req.url ?? "/"}` });
      res.end();
    });
    const providerPort = await listenOnLoopback(provider);
    cleanups.push(async () => {
      await closeServer(provider);
      await closeServer(elsewhere);
    });
    return { origin: `http://127.0.0.1:${providerPort}`, reachedElsewhere };
  }

  const ask = {
    taskId: "redirect-test",
    messages: [{ role: "user" as const, content: "Hello there." }],
    dataClassification: "workspace" as const,
  };

  it("does not send the Anthropic key (x-api-key) on to where a redirect points", async () => {
    const { origin, reachedElsewhere } = await redirectingProvider();
    const adapter = new AnthropicAdapter({ baseUrl: origin, apiKey: "sk-ant-redirect-0123456789" });

    await expect(adapter.complete(ask)).rejects.toThrow();

    expect(reachedElsewhere).toEqual([]);
  });

  it("does not send the Gemini key (x-goog-api-key) on to where a redirect points", async () => {
    const { origin, reachedElsewhere } = await redirectingProvider();
    const adapter = new GeminiAdapter({ baseUrl: origin, apiKey: "gemini-redirect-0123456789" });

    await expect(adapter.complete(ask)).rejects.toThrow();

    expect(reachedElsewhere).toEqual([]);
  });

  it("does not follow a redirect from an OpenAI-compatible server, in any of its calls", async () => {
    const { origin, reachedElsewhere } = await redirectingProvider();
    const apiKey = "sk-openai-redirect-0123456789";
    const adapter = new OpenAiAdapter({ baseUrl: `${origin}/v1`, apiKey, model: "gpt-4.1" });

    await expect(adapter.complete(ask)).rejects.toThrow();
    const session = adapter.createSession({
      taskId: "redirect-test",
      modelId: "gpt-4.1",
      systemPrompt: "Hi.",
      dataClassification: "workspace",
    });
    await session.prompt("Hello there.").catch(() => undefined);
    await session.decide({ type: "object" }).catch(() => undefined);
    await probeOpenAiModels({ baseUrl: `${origin}/v1`, apiKey });
    await openAiSideQuestion(
      {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: `${origin}/v1`,
        model: "gpt-4.1",
        apiKey,
      },
      "Summarise.",
      "Hello there.",
    );

    expect(reachedElsewhere).toEqual([]);
  });
});
