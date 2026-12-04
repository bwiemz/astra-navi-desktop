import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openAiSideQuestion, probeOpenAiModels } from "../src/core/openaiBackend.ts";
import { AnthropicAdapter } from "../src/core/providers/anthropic.ts";
import { GeminiAdapter } from "../src/core/providers/gemini.ts";
import { OpenAiAdapter } from "../src/core/providers/openai.ts";
import { sameOriginRedirectsOnly } from "../src/core/sameOriginFetch.ts";
import { HybridVisualGrounder } from "../src/core/visualGrounder.ts";

/**
 * A provider key goes to the address it was configured for and nowhere else. `fetch` drops
 * `Authorization` when a redirect leaves the origin, but not Anthropic's `x-api-key` or
 * Gemini's `x-goog-api-key`, and the prompt goes along either way: so a provider call (and
 * any call carrying a key or the user's words to a configured server) follows a redirect
 * only within the origin it was sent to. Real servers on 127.0.0.1 and the real `fetch`.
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

interface Recorded {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A server on 127.0.0.1 that records each request and answers it with `answer`. */
async function recordingServer(
  answer: (req: Recorded, res: ServerResponse) => void,
): Promise<{ origin: string; seen: Recorded[] }> {
  const seen: Recorded[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: Recorded = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(recorded);
      answer(recorded, res);
    });
  });
  const port = await listenOnLoopback(server);
  cleanups.push(() => closeServer(server));
  return { origin: `http://127.0.0.1:${port}`, seen };
}

function json(res: ServerResponse, payload: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

const chatReply = {
  id: "chatcmpl-test",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: "Fine." }, finish_reason: "stop" }],
};

describe("a redirect within the same origin is followed", () => {
  it("follows a local server's trailing-slash 301 when listing models", async () => {
    const server = await recordingServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(301, { location: "/v1/models/" });
        res.end();
        return;
      }
      json(res, { data: [{ id: "local-model" }] });
    });

    const probe = await probeOpenAiModels({ baseUrl: `${server.origin}/v1`, apiKey: "sk-local" });

    expect(probe.ok).toBe(true);
    expect(probe.models).toContain("local-model");
    expect(server.seen.map((r) => r.url)).toEqual(["/v1/models", "/v1/models/"]);
  });

  it("re-sends a prompt on a same-origin 308, to that origin only", async () => {
    const server = await recordingServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        res.writeHead(308, { location: "/v1/chat/completions/" });
        res.end();
        return;
      }
      json(res, chatReply);
    });
    const adapter = new OpenAiAdapter({
      baseUrl: `${server.origin}/v1`,
      apiKey: "sk-local",
      model: "local-model",
    });

    const reply = await adapter.complete({
      taskId: "redirect-test",
      messages: [{ role: "user", content: "Hello there." }],
      dataClassification: "workspace",
    });

    expect(reply.text).toBe("Fine.");
    const [first, second] = server.seen;
    expect(server.seen).toHaveLength(2);
    expect(second?.method).toBe("POST");
    expect(second?.body).toBe(first?.body);
    expect(second?.body).toContain("Hello there.");
  });

  it("stops after a few hops within the origin", async () => {
    const server = await recordingServer((req, res) => {
      res.writeHead(307, { location: `${req.url}x` });
      res.end();
    });
    const fetchFn = sameOriginRedirectsOnly(fetch);

    await expect(fetchFn(`${server.origin}/a`, { method: "POST", body: "{}" })).rejects.toThrow(
      /Too many redirects/,
    );
    expect(server.seen).toHaveLength(4);
  });

  it("turns a 303 into a GET without the body, as fetch does", async () => {
    const server = await recordingServer((req, res) => {
      if (req.url === "/submit") {
        res.writeHead(303, { location: "/result" });
        res.end();
        return;
      }
      json(res, { ok: true });
    });
    const fetchFn = sameOriginRedirectsOnly(fetch);

    const res = await fetchFn(`${server.origin}/submit`, { method: "POST", body: "secret words" });

    expect(res.status).toBe(200);
    expect(server.seen.map((r) => `${r.method} ${r.url} ${r.body}`)).toEqual([
      "POST /submit secret words",
      "GET /result ",
    ]);
  });
});

describe("a redirect to another origin is refused, with nothing sent there", () => {
  async function crossOriginPair(status: number): Promise<{
    origin: string;
    elsewhere: Recorded[];
  }> {
    const elsewhere = await recordingServer((_req, res) => json(res, chatReply));
    const server = await recordingServer((req, res) => {
      res.writeHead(status, { location: `${elsewhere.origin}${req.url}` });
      res.end();
    });
    return { origin: server.origin, elsewhere: elsewhere.seen };
  }

  it.each([301, 302, 303, 307, 308])("refuses a cross-origin %i", async (status) => {
    const { origin, elsewhere } = await crossOriginPair(status);
    const fetchFn = sameOriginRedirectsOnly(fetch);

    await expect(
      fetchFn(`${origin}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer sk-secret", "x-api-key": "sk-secret" },
        body: "the user's words",
      }),
    ).rejects.toThrow(/another address/);
    expect(elsewhere).toEqual([]);
  });

  it("refuses one from the visual grounder (a screenshot and its token)", async () => {
    const { origin, elsewhere } = await crossOriginPair(307);
    const grounder = new HybridVisualGrounder({
      primary: {
        model: "ui-tars-1.5-7b",
        endpointUrl: origin,
        authToken: "grounder-token-0123456789",
      },
      requestTimeoutMs: 5_000,
    });

    const result = await grounder.groundElement({
      imagePng: Buffer.from("not really a png"),
      imageSize: { width: 10, height: 10 },
      targetDescription: "the play button",
      accessibility: {
        hasMatchingLabeledElement: false,
        labeledInteractiveCount: 0,
        opaqueCanvasDetected: true,
      },
    });

    expect(result.grounded).toBe(false);
    expect(elsewhere).toEqual([]);
  });
});
