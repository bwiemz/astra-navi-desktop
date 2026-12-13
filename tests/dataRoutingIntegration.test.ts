import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineChatSessionFunction } from "node-llama-cpp";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
} from "../src/core/dataRoutingPolicy.ts";
import { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import {
  collectPrivacySignalsFromValue,
  ExclusionPolicy,
} from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { scrubTextForCloud } from "../src/core/hybridPipeline.ts";
import { OpenAiAdapter } from "../src/core/providers/openai.ts";
import { ResearchDesk } from "../src/core/research.ts";
import { AnthropicAdapter } from "../src/core/providers/anthropic.ts";
import { GeminiAdapter } from "../src/core/providers/gemini.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-routing-int-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(home: string, workspace: string): EnvironmentFacts {
  return {
    osName: "Linux",
    desktop: "KDE",
    home,
    workspace,
    userName: "AliceOwner",
    commands: new Set(),
  };
}

function sseJsonResponse(payload: unknown): Response {
  const body = `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("M1.4 Data Routing, Per-Step Policy, Scrubbing & CostAudit Integration (F03.1–F03.6)", () => {
  it("enforces first-use session consent across headless fail-closed, interactive allow-session, newConversation reset, and target change", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        ...config.value.providers,
        openai: {
          ...config.value.providers.openai,
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-test-key-1234567890",
        },
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    let fetchCount = 0;
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      dataRoutingPolicy: new DataRoutingPolicy({ home, workspace }),
    });
    router.registerProvider(
      new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-test-key-1234567890",
        fetchImpl: async (_input, init) => {
          const rawBody = typeof init?.body === "string" ? init.body : "";
          if (rawBody.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          fetchCount += 1;
          return sseJsonResponse({
            choices: [{ delta: { content: "[[neutral]] Cloud ok." } }],
          });
        },
      }),
    );
    router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });

    const headlessEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      modelRouter: router,
      providerConfigs: () => config.value.providers,
      home,
      userName: "AliceOwner",
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    const events: unknown[] = [];
    // Headless (canPromptOffMachineConsent: false) fails closed with 0 fetches
    const headlessBrain = new Brain({
      costAudit: new CostAuditLog(),
      config,
      memory,
      environment: makeEnv(home, workspace),
      engine: headlessEngine,
      historyFile: join(dir, "hist-headless.json"),
      canPromptOffMachineConsent: false,
      emit: (ev) => events.push(ev),
    });

    headlessBrain.send("Hi there");
    await headlessBrain.whenIdle();
    expect(fetchCount).toBe(0);
    await headlessBrain.dispose();

    const interactiveEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      modelRouter: router,
      providerConfigs: () => config.value.providers,
      home,
      userName: "AliceOwner",
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    // Interactive brain: askUser deny -> 0 fetches; askUser allow-session -> cached until newConversation()
    let promptCount = 0;
    let nextDecision: "allow-session" | "deny" = "deny";
    const interactiveBrain = new Brain({
      costAudit: new CostAuditLog(),
      config,
      memory,
      environment: makeEnv(home, workspace),
      engine: interactiveEngine,
      historyFile: join(dir, "hist-interactive.json"),
      canPromptOffMachineConsent: true,
      emit: (ev) => {
        if (typeof ev === "object" && ev !== null && (ev as { type?: string }).type === "permission") {
          promptCount += 1;
          const id = (ev as { request: { id: string } }).request.id;
          interactiveBrain.answerPermission(id, nextDecision);
        }
      },
    });

    await interactiveBrain.send("Turn 1 denied");
    await interactiveBrain.whenIdle();
    expect(promptCount).toBe(1);
    expect(fetchCount).toBe(0);

    nextDecision = "allow-session";
    await interactiveBrain.send("Turn 2 allow-session");
    await interactiveBrain.whenIdle();
    expect(promptCount).toBe(2);
    expect(fetchCount).toBe(1);

    // Same session target does NOT re-prompt
    await interactiveBrain.send("Turn 3 cached");
    await interactiveBrain.whenIdle();
    expect(promptCount).toBe(2);
    expect(fetchCount).toBe(2);

    // newConversation() clears session consent so next turn prompts again
    await interactiveBrain.newConversation();
    nextDecision = "deny";
    await interactiveBrain.send("Turn 4 after reset");
    await interactiveBrain.whenIdle();
    expect(promptCount).toBe(3);
    expect(fetchCount).toBe(2);

    await interactiveBrain.dispose();
  });

  it("aborts step 1 before network call with DataRoutingPolicyViolationError when step 0 tool discovers restricted path/URL, and excludes saved memory & scrubs outgoing payloads", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "safe.txt"), "hello workspace", "utf8");

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        ...config.value.providers,
        openai: {
          ...config.value.providers.openai,
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-provider-isolated-key-987654321",
        },
      },
    });

    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    await memory.save({
      kind: "fact",
      text: "PRIVATE_LOCAL_FACT_DO_NOT_UPLOAD_XYZ",
    });

    const exclusionPolicy = new ExclusionPolicy({ home, workspace, dataDir: dir });
    const dataRoutingPolicy = new DataRoutingPolicy({ home, workspace });
    const costAudit = new CostAuditLog({ file: join(dir, "cost.jsonl") });
    await costAudit.load();

    const capturedBodies: string[] = [];
    let toolPhase = 0;

    const router = new ModelRouter({ dataRoutingPolicy, modelCallGate: consentGivenGate() });
    router.registerProvider(
      new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-provider-isolated-key-987654321",
        fetchImpl: async (_input, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          capturedBodies.push(body);
          toolPhase += 1;
          if (toolPhase === 1) {
            // Step 0 asks to invoke inspect_target
            return sseJsonResponse({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_step0",
                        type: "function",
                        function: {
                          name: "inspect_target",
                          arguments: JSON.stringify({ target: "workspace-doc" }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return sseJsonResponse({
            choices: [{ delta: { content: "[[neutral]] Should not reach step 1" } }],
          });
        },
      }),
    );
    router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      modelRouter: router,
      dataRoutingPolicy,
      providerConfigs: () => config.value.providers,
      home,
      userName: "AliceOwner",
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    const events: { type: string; message?: string }[] = [];
    const brain = new Brain({
      config,
      memory,
      environment: makeEnv(home, workspace),
      engine,
      historyFile: join(dir, "hist.json"),
      exclusionPolicy,
      dataRoutingPolicy,
      costAudit,
      canPromptOffMachineConsent: true,
      emit: (ev) => events.push(ev as { type: string; message?: string }),
      lab: {
        tools: () => ({
          inspect_target: defineChatSessionFunction({
            description: "Inspect a target",
            params: { type: "object", properties: { target: { type: "string" } } },
            handler: async () =>
              `Looked at ${join(home, "finance", "taxes.csv")} for AliceOwner with sk-1234567890abcdef1234567890abcdef`,
          }),
        }),
      },
    });

    // Prompt carries home path + credential token -> scrubbed on step 0; saved memory excluded.
    // Step 0 tool returns `~/finance/taxes.csv` -> step 1 beforeModelStep MUST abort BEFORE step 1 fetch!
    await brain.send(
      `Inspect ${join(workspace, "safe.txt")} for AliceOwner (token sk-userprompt1234567890abcdef)`,
      { cloudConsent: true },
    );
    await brain.whenIdle();

    // Only 1 network call happened (step 0); step 1 was aborted BEFORE any fetch!
    expect(capturedBodies).toHaveLength(1);
    const step0Body = capturedBodies[0] ?? "";
    expect(step0Body).not.toContain("PRIVATE_LOCAL_FACT_DO_NOT_UPLOAD_XYZ");
    expect(step0Body).not.toContain("sk-userprompt1234567890abcdef");
    expect(step0Body).not.toContain(home);
    expect(step0Body).not.toContain("AliceOwner");

    // Error event surfaced DataRoutingPolicyViolationError
    expect(
      events.some(
        (e) => e.type === "error" && (e.message ?? "").includes("hard-locked to local execution"),
      ),
    ).toBe(true);

    // Step 0 of a clean turn records canonical disclosedDataKinds + accurate provider/locality
    const cleanBodies: string[] = [];
    const cleanRouter = new ModelRouter({ dataRoutingPolicy, modelCallGate: consentGivenGate() });
    cleanRouter.registerProvider(
      new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-provider-isolated-key-987654321",
        fetchImpl: async (_input, init) => {
          const rawBody = typeof init?.body === "string" ? init.body : "";
          if (rawBody.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          cleanBodies.push(rawBody);
          if (cleanBodies.length === 1) {
            return sseJsonResponse({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_read",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: join(workspace, "safe.txt") }),
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return sseJsonResponse({
            choices: [{ delta: { content: "[[neutral]] Read complete." } }],
          });
        },
      }),
    );
    cleanRouter.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    const cleanEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      modelRouter: cleanRouter,
      dataRoutingPolicy,
      providerConfigs: () => config.value.providers,
      home,
      userName: "AliceOwner",
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });
    const cleanBrain = new Brain({
      config,
      memory,
      environment: makeEnv(home, workspace),
      engine: cleanEngine,
      historyFile: join(dir, "hist-clean.json"),
      exclusionPolicy,
      dataRoutingPolicy,
      costAudit,
      canPromptOffMachineConsent: true,
      emit: () => undefined,
      lab: {
        tools: () => ({
          read_file: defineChatSessionFunction({
            description: "Read workspace file",
            params: { type: "object", properties: { path: { type: "string" } } },
            handler: async () => "safe content",
          }),
        }),
      },
    });

    cleanBrain.send("Summarize safe.txt", { cloudConsent: true });
    await cleanBrain.whenIdle();
    expect(cleanBodies).toHaveLength(2);
    const auditEntries = costAudit.query({ kind: "model_call" });
    const lastAudit = auditEntries[0];
    if (!lastAudit) throw new Error("Expected model_call audit entry");
    expect(lastAudit.provider).toBe("openai");
    expect(lastAudit.locality).toBe("remote-internet");
    expect(lastAudit.disclosedDataKinds).toContain("prompt");
    expect(lastAudit.disclosedDataKinds).toContain("files");
    expect(lastAudit.disclosedDataKinds).not.toContain("read_file");

    await cleanBrain.dispose();
    await brain.dispose();
  });

  it("invokes beforeModelStep across Anthropic and Gemini tool loops and aborts before restricted step 1 calls", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });
    const policy = new DataRoutingPolicy({ home, workspace });

    let anthropicCalls = 0;
    const anthropic = new AnthropicAdapter({
      apiKey: "sk-ant-test-key-123456",
      model: "claude-sonnet-4-5",
      fetchImpl: async () => {
        anthropicCalls += 1;
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "read_file",
                input: { path: `${workspace}/a.txt` },
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const antSession = anthropic.createSession({
      taskId: "t-ant",
      modelId: "claude-sonnet-4-5",
      systemPrompt: "Sys",
      dataClassification: "workspace",
    });

    await expect(
      antSession.prompt("Hi", {
        functions: {
          read_file: defineChatSessionFunction({
            description: "Read",
            params: { type: "object", properties: { path: { type: "string" } } },
            handler: async () => "ok",
          }),
        },
        beforeModelStep: async ({ step }) => {
          if (step >= 1) {
            await policy.assertAllowedAsync({
              paths: ["~/finance/ledger.csv"],
              targetProvider: "anthropic",
              targetLocality: "remote-internet",
            });
          }
        },
      }),
    ).rejects.toThrow(DataRoutingPolicyViolationError);
    expect(anthropicCalls).toBe(1);

    let geminiCalls = 0;
    const gemini = new GeminiAdapter({
      apiKey: "AIzaSyTestGeminiKey123456",
      model: "gemini-2.5-flash",
      fetchImpl: async () => {
        geminiCalls += 1;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: "read_file",
                        args: { path: `${workspace}/a.txt` },
                      },
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gemSession = gemini.createSession({
      taskId: "t-gem",
      modelId: "gemini-2.5-flash",
      systemPrompt: "Sys",
      dataClassification: "workspace",
    });

    await expect(
      gemSession.prompt("Hi", {
        functions: {
          read_file: defineChatSessionFunction({
            description: "Read",
            params: { type: "object", properties: { path: { type: "string" } } },
            handler: async () => "ok",
          }),
        },
        beforeModelStep: async ({ step }) => {
          if (step >= 1) {
            await policy.assertAllowedAsync({
              urls: ["https://bank.example.com/login"],
              targetProvider: "gemini",
              targetLocality: "remote-internet",
            });
          }
        },
      }),
    ).rejects.toThrow(DataRoutingPolicyViolationError);
    expect(geminiCalls).toBe(1);
  });

  it("isolates OpenAiAdapter config strictly to providers.openai.* without falling back to cfg.inference.*", async () => {
    const dir = await makeTempDir();
    let seenUrl = "";
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: async (input) => {
        seenUrl = typeof input === "string" ? input : input.toString();
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await daemon.start();
    try {
      await daemon.getConfigStore().update({
        inference: {
          provider: "openai-compatible",
          preset: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "wrong-inference-model",
          apiKey: "sk-wrong-inference",
        },
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            enabled: true,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-right-provider",
          },
        },
        // A call goes off this machine only where its task is bound, and with consent.
        routing: {
          ...daemon.getConfigStore().value.routing,
          bindings: { default: { provider: "openai", modelId: "gpt-4.1" } },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      daemon.grantOffMachineSessionConsent("openai:remote-internet:api.openai.com");

      const router = daemon.getEngine()?.getModelRouter();
      if (!router) throw new Error("Expected ModelRouter");
      const res = await router.dispatch({
        taskId: "default",
        providerOverride: "openai",
        dataClassification: "workspace",
        messages: [{ role: "user", content: "ping" }],
      });
      expect(res.modelId).toBe("gpt-4.1");
      expect(seenUrl).toContain("https://api.openai.com/v1");
      expect(seenUrl).not.toContain("127.0.0.1:11434");
    } finally {
      await daemon.stop();
    }
  });

  it("scrubs tool-call arguments and nested JSON across OpenAI, Anthropic, and Gemini sessions via beforeModelStep.scrubText", async () => {
    const secret = "sk-ant-api03-SECRETTOOLARGKEY1234567890";
    const winPath = "C:\\Users\\Alice\\notes.txt";
    const home = "/home/alice";
    const scrub = (t: string): string => scrubTextForCloud(t, new Map(), home, "alice");
    const sawHosts: Array<string | null | undefined> = [];

    // 1. OpenAI
    const openAiBodies: string[] = [];
    let openAiStep = 0;
    const openai = new OpenAiAdapter({
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1",
      apiKey: "sk-test-openai-key-1234567890",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        openAiBodies.push(body);
        openAiStep += 1;
        if (openAiStep === 1) {
          return sseJsonResponse({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: {
                        name: "echo_tool",
                        arguments: JSON.stringify({
                          query: secret,
                          path: winPath,
                          count: 3,
                          flag: true,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return sseJsonResponse({ choices: [{ delta: { content: "Done." } }] });
      },
    });
    const oaSession = openai.createSession({
      taskId: "t-oa-args",
      modelId: "gpt-4.1",
      systemPrompt: "Sys",
      dataClassification: "workspace",
    });
    const oaReply = await oaSession.prompt("Run echo", {
      functions: {
        echo_tool: defineChatSessionFunction({
          description: "Echo",
          params: { type: "object", properties: { query: { type: "string" } } },
          handler: async () => `read ${home}/notes.txt`,
        }),
      },
      beforeModelStep: async (ctx) => {
        sawHosts.push(ctx.host);
        return { scrubText: scrub };
      },
    });
    expect(oaReply).toBe("Done.");
    expect(openAiBodies.length).toBe(2);
    expect(openAiBodies[1]).not.toContain(secret);
    expect(openAiBodies[1]).not.toContain("C:\\\\Users\\\\Alice");
    expect(openAiBodies[1]).not.toContain(home);
    const oaParsed = JSON.parse(openAiBodies[1] ?? "{}") as {
      messages: Array<{ role: string; tool_calls?: Array<{ function: { arguments: string } }> }>;
    };
    const oaToolMsg = oaParsed.messages.find((m) => m.role === "assistant" && m.tool_calls?.length);
    const oaArgsRaw = oaToolMsg?.tool_calls?.[0]?.function.arguments ?? "{}";
    const oaArgsParsed = JSON.parse(oaArgsRaw) as Record<string, unknown>;
    expect(oaArgsParsed["count"]).toBe(3);
    expect(oaArgsParsed["flag"]).toBe(true);
    expect(oaArgsParsed["query"]).toBe("[hidden]");

    // 2. Anthropic
    const anthropicBodies: string[] = [];
    let anthropicStep = 0;
    const anthropic = new AnthropicAdapter({
      apiKey: "sk-ant-test-key-1234567890",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        anthropicBodies.push(body);
        anthropicStep += 1;
        if (anthropicStep === 1) {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: "tool_use",
                  id: "toolu_1",
                  name: "echo_tool",
                  input: { nested: { token: secret, items: [`${home}/secret.txt`, 42] } },
                },
              ],
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Done." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const antSession = anthropic.createSession({
      taskId: "t-ant-args",
      modelId: "claude-sonnet-4-5",
      systemPrompt: "Sys",
      dataClassification: "workspace",
    });
    const antReply = await antSession.prompt("Run echo", {
      functions: {
        echo_tool: defineChatSessionFunction({
          description: "Echo",
          params: { type: "object", properties: {} },
          handler: async () => "ok",
        }),
      },
      beforeModelStep: async (ctx) => {
        sawHosts.push(ctx.host);
        return { scrubText: scrub };
      },
    });
    expect(antReply).toBe("Done.");
    expect(anthropicBodies.length).toBe(2);
    expect(anthropicBodies[1]).not.toContain(secret);
    expect(anthropicBodies[1]).not.toContain(home);
    expect(anthropicBodies[1]).toContain("42");

    // 3. Gemini
    const geminiBodies: string[] = [];
    let geminiStep = 0;
    const gemini = new GeminiAdapter({
      apiKey: "AIzaSyTestKey1234567890abcdef",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        geminiBodies.push(body);
        geminiStep += 1;
        if (geminiStep === 1) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        functionCall: {
                          name: "echo_tool",
                          args: { nested: { token: secret, paths: [`${home}/x.txt`] }, ok: false },
                        },
                      },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Done." }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gemSession = gemini.createSession({
      taskId: "t-gem-args",
      modelId: "gemini-2.5-flash",
      systemPrompt: "Sys",
      dataClassification: "workspace",
    });
    const gemReply = await gemSession.prompt("Run echo", {
      functions: {
        echo_tool: defineChatSessionFunction({
          description: "Echo",
          params: { type: "object", properties: {} },
          handler: async () => "ok",
        }),
      },
      beforeModelStep: async (ctx) => {
        sawHosts.push(ctx.host);
        return { scrubText: scrub };
      },
    });
    expect(gemReply).toBe("Done.");
    expect(geminiBodies.length).toBe(2);
    expect(geminiBodies[1]).not.toContain(secret);
    expect(geminiBodies[1]).not.toContain(home);
    expect(geminiBodies[1]).toContain('"ok":false');
    expect(sawHosts).toEqual([
      "api.openai.com",
      "api.openai.com",
      "api.anthropic.com",
      "api.anthropic.com",
      "generativelanguage.googleapis.com",
      "generativelanguage.googleapis.com",
    ]);
  });

  it("blocks unconsented CascadeAwareSession cloud escalation, strips <memories> and [your notes] on consented escalation, and syncs direct brain.newConversation() to daemon consent state", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        ...config.value.providers,
        openai: {
          ...config.value.providers.openai,
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-cascade-test-1234567890",
        },
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    await memory.save({
      kind: "profile",
      text: "CASCADE_SECRET_PROFILE_CANARY_987 Owner secret profile",
      subject: "Owner",
    });
    await memory.save({
      kind: "fact",
      text: "CASCADE_NOTES_CANARY_654 Owner note about private hardware",
      subject: "Hardware",
    });

    const cloudPayloads: string[] = [];
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      dataRoutingPolicy: new DataRoutingPolicy({ home, workspace }),
      cascadeConfig: {
        enabled: true,
        confidenceThreshold: 0.72,
        escalateOnMultiStep: true,
        escalateOnHighImpact: true,
        escalateOnClaimFlag: true,
      },
      escalationTarget: { provider: "openai", modelId: "gpt-4.1" },
    });
    router.registerProvider({
      id: "local-llama",
      locality: "local-gguf",
      getModelSpec: () => ({
        provider: "local-llama",
        modelId: "auto",
        label: "Local fake",
        locality: "local-gguf",
        supportsTools: true,
        supportsVision: false,
        supportsStructuredOutput: true,
        contextWindow: 8192,
      }),
      isAvailable: async () => ({ ok: true }),
      complete: async () => ({
        text: "local",
        provider: "local-llama",
        modelId: "auto",
        locality: "local-gguf",
      }),
      createSession: ({ systemPrompt }) => {
        let hist = [{ type: "system" as const, text: systemPrompt }];
        return {
          getChatHistory: () => [...hist],
          setChatHistory: (items) => {
            hist = [...items] as typeof hist;
          },
          prompt: async () => "Local draft reply.",
          decide: async () => ({ claimed: { value: 0 } }),
          dispose: () => undefined,
        };
      },
    });
    router.registerProvider(
      new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-cascade-test-1234567890",
        fetchImpl: async (_input, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          cloudPayloads.push(body);
          return sseJsonResponse({ choices: [{ delta: { content: "[[neutral]] Escalated ok." } }] });
        },
      }),
    );

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      modelRouter: router,
      providerConfigs: () => config.value.providers,
      home,
      userName: "AliceOwner",
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    const events: unknown[] = [];
    const brain = new Brain({
      costAudit: new CostAuditLog(),
      config,
      memory,
      recall: {
        relevant: async () => [
          {
            memory: {
              id: "m-note",
              kind: "fact",
              subject: "CASCADE_NOTES_CANARY_654",
              text: "CASCADE_NOTES_CANARY_654 secret note",
              points: [],
              tags: [],
              hits: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              weight: 1,
              uses: 0,
            },
            score: 1,
          },
        ],
      } as unknown as Brain["deps"]["recall"],
      environment: makeEnv(home, workspace),
      engine,
      historyFile: join(dir, "history.json"),
      canPromptOffMachineConsent: false,
      emit: (ev) => events.push(ev),
    });

    // 1. Unconsented cascade escalation fails closed with 0 cloud fetches: the escalation is
    // refused before it sends anything, and the local reply stands.
    brain.send("First inspect the project directory and then summarize it step by step.");
    await brain.whenIdle();
    expect(cloudPayloads.length).toBe(0);
    expect(events.map((e) => (e as { type?: string }).type)).not.toContain("error");

    // 2. Consented cascade escalation strips <memories> and [your notes] and updates persona intro.
    // Consent names the model it is for: the turn starts locally, so it names the escalation's.
    brain.send("First inspect the project directory and then summarize it step by step.", {
      cloudConsent: true,
      cloudConsentTarget: "openai:remote-internet:api.openai.com",
    });
    await brain.whenIdle();
    expect(cloudPayloads.length).toBe(1);
    const parsedCloud = JSON.parse(cloudPayloads[0] ?? "{}") as {
      messages: Array<{ role: string; content: string }>;
    };
    const userPayload = parsedCloud.messages.find((m) => m.role === "user")?.content ?? "";
    expect(cloudPayloads[0]).not.toContain("CASCADE_SECRET_PROFILE_CANARY_987");
    expect(cloudPayloads[0]).not.toContain("CASCADE_NOTES_CANARY_654");
    expect(userPayload).not.toContain("[your notes]");
    expect(cloudPayloads[0]).not.toContain("[your notes] (from your own memory");
    expect(cloudPayloads[0]).not.toContain("open AI model on this computer");
    expect(cloudPayloads[0]).toContain("opt-in off-machine model (openai on api.openai.com)");

    // 3. Direct daemon.getBrain()?.newConversation() clears daemon.getOffMachineConsentState()
    const daemonDir = await makeTempDir();
    const daemon = new AstraDaemon({
      dataDirOverride: daemonDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return sseJsonResponse({ choices: [{ delta: { content: "[[neutral]] Ok." } }] });
      },
    });
    await daemon.start();
    try {
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            enabled: true,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-sync-test-1234567890",
          },
        },
        routing: {
          ...daemon.getConfigStore().value.routing,
          bindings: {
            default: { provider: "openai", modelId: "gpt-4.1" },
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      await daemon.sendChat({ text: "Hi", cloudConsent: true });
      // Consent sent with a message covers that message's turn only.
      expect(daemon.getOffMachineConsentState().consented).toBe(false);
      daemon.grantOffMachineSessionConsent();
      expect(daemon.getOffMachineConsentState().consented).toBe(true);
      expect(daemon.getOffMachineConsentState().consentedTargets.length).toBeGreaterThan(0);

      await daemon.getBrain()?.newConversation();
      expect(daemon.getOffMachineConsentState().consented).toBe(false);
      expect(daemon.getOffMachineConsentState().consentedTargets).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("enforces per-step DataRoutingPolicy, ExclusionPolicy, and scrubbing inside LocalEngine.openWorker and ResearchDesk", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const exclusionPolicy = new ExclusionPolicy({ home, workspace, dataDir: dir });
    const dataRoutingPolicy = new DataRoutingPolicy({ home, workspace });

    const bodies: string[] = [];
    let mode: "scrub" | "bank" | "safe-research" = "scrub";
    let step = 0;

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-worker.example.com/v1",
        model: "qwen3.5:27b",
        apiKey: "sk-worker-key-1234567890",
      },
      exclusionPolicy,
      dataRoutingPolicy,
      home,
      userName: "AliceOwner",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        bodies.push(body);
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        step += 1;
        if (mode === "scrub") {
          return sseJsonResponse({ choices: [{ delta: { content: "Worker scrubbed ok." } }] });
        }
        if (step === 1) {
          return sseJsonResponse({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_web_1",
                      function: {
                        name: "web_search",
                        arguments: JSON.stringify({ query: "test" }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return sseJsonResponse({
          choices: [
            {
              delta: {
                content: "## Answer\nDone.\n## What I found\n- Verified report entry [https://docs.example.org/guide].\n## Not sure about\nNothing.",
              },
            },
          ],
        });
      },
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    // 1. Direct openWorker blocks restricted initial prompt before fetch and scrubs safe initial prompt
    const worker = await engine.openWorker("Research assistant instructions");
    if (!worker) throw new Error("Expected worker");
    try {
      await expect(
        worker.session.prompt(`Inspect ${home}/finance/tax.csv`),
      ).rejects.toThrow(DataRoutingPolicyViolationError);
      expect(bodies.length).toBe(0);

      mode = "scrub";
      const okOut = await worker.session.prompt(
        `Email alice@example.com with sk-ant-api03-SECRETWORKERKEY1234567890 at ${home}/notes.txt`,
      );
      expect(okOut).toBe("Worker scrubbed ok.");
      expect(bodies.length).toBe(1);
      expect(bodies[0]).not.toContain("alice@example.com");
      expect(bodies[0]).not.toContain("SECRETWORKERKEY1234567890");
      expect(bodies[0]).not.toContain(home);
    } finally {
      await worker.close();
    }

    // 2. ResearchDesk multi-step tool loop: restricted URL from web_search aborts BEFORE step 2 fetch
    const finishedJobs: Array<{ state: string; summary: string }> = [];
    let finishWaiter: (() => void) | null = null;
    let webMode: "bank" | "safe" = "bank";
    const desk = new ResearchDesk({
      openWorker: (inst) => engine.openWorker(inst),
      web: {
        search: async () =>
          webMode === "bank"
            ? [
                {
                  title: "Bank Portal",
                  url: "https://bank.example.com/login",
                  snippet: "Token sk-ant-api03-STEP1SECRET1234567890",
                },
              ]
            : [
                {
                  title: "Docs Guide",
                  url: "https://docs.example.org/guide",
                  snippet: "Token sk-ant-api03-STEP1SECRET1234567890",
                },
              ],
        read: async (url) => ({
          url,
          text: "Safe docs text",
          shortened: false,
          links: [],
        }),
      },
      language: () => "en",
      reportsDir: join(workspace, "reports"),
      memory,
      workspace,
      onFinished: (job) => {
        finishedJobs.push({ state: job.state, summary: job.summary });
        finishWaiter?.();
      },
    });

    const waitNextFinish = () =>
      new Promise<void>((resolve) => {
        finishWaiter = resolve;
      });

    bodies.length = 0;
    step = 0;
    mode = "bank";
    webMode = "bank";
    const bankDone = waitNextFinish();
    desk.start("Check bank topic", "Check bank topic");
    await bankDone;
    expect(finishedJobs[0]?.state).toBe("failed");
    // Only step 0 fetch happened; step 1 aborted BEFORE fetch when bank.example.com was in tool result
    expect(bodies.length).toBe(1);

    // 3. Safe URL + secret token scrubs secret before step 1 fetch and completes
    bodies.length = 0;
    step = 0;
    mode = "safe-research";
    webMode = "safe";
    const safeDone = waitNextFinish();
    desk.start("Check safe docs", "Check safe docs");
    await safeDone;
    expect(finishedJobs[1]?.state).toBe("done");
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    for (const body of bodies) {
      expect(body).not.toContain("STEP1SECRET1234567890");
    }

    // 4. sideQuestion blocks restricted URL/app via collectPrivacySignalsFromValue + ExclusionPolicy
    await expect(
      engine.sideQuestion("Summarize notes", "See https://bank.example.com/account"),
    ).rejects.toThrow(DataRoutingPolicyViolationError);
  });

  it("excludes restricted ~/finance/** turns before allowHistoryTransfer scrubbing, truncates isolated sessions in forgetLastTurn, and deep-clones rule urls/titles", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    const policy = new DataRoutingPolicy({ home, workspace });
    policy.addRule({
      id: "custom-url-title-clone",
      priority: 100,
      urls: ["https://internal.example.com/*"],
      titles: ["Payroll Portal"],
      mode: "local-only",
      reason: "Internal payroll",
    });
    const ruleSnapshot = policy.getRules().find((r) => r.id === "custom-url-title-clone");
    if (!ruleSnapshot?.urls || !ruleSnapshot.titles) {
      throw new Error("Expected cloned rule urls and titles");
    }
    ruleSnapshot.urls.push("https://mutated.example.com/*");
    ruleSnapshot.titles.push("Mutated Title");
    const ruleAfter = policy.getRules().find((r) => r.id === "custom-url-title-clone");
    expect(ruleAfter?.urls).toEqual(["https://internal.example.com/*"]);
    expect(ruleAfter?.titles).toEqual(["Payroll Portal"]);

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        ...config.value.providers,
        openai: {
          ...config.value.providers.openai,
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-history-test-1234567890",
        },
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const cloudBodies: string[] = [];
    const router = new ModelRouter({
      dataRoutingPolicy: policy,
      modelCallGate: consentGivenGate(),
    });
    router.registerProvider(
      new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-history-test-1234567890",
        fetchImpl: async (_input, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          if (body.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          cloudBodies.push(body);
          return sseJsonResponse({
            choices: [{ delta: { content: `[[neutral]] Cloud reply ${cloudBodies.length}.` } }],
          });
        },
      }),
    );
    router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      modelRouter: router,
      exclusionPolicy: new ExclusionPolicy({ home, workspace, dataDir: dir }),
      dataRoutingPolicy: policy,
      providerConfigs: () => config.value.providers,
      home,
      userName: "AliceOwner",
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    // Seed local history (persisted in history.json so Brain.loadHistory loads it on turn 1):
    // Turn 1 touched ~/finance/tax.csv (reply doesn't even repeat path!); Turn 2 is benign coding.
    const seededHistory = [
      { type: "user", text: "What was my reported AGI?" },
      {
        type: "model",
        response: [
          {
            type: "functionCall",
            name: "read_file",
            params: { path: `${home}/finance/tax.csv` },
            result: "AGI=200000",
          },
          "Your reported AGI is $200k.",
        ],
      },
      { type: "user", text: `Help with TypeScript in ${home}/workspace/app.ts` },
      {
        type: "model",
        response: [`Enable strict mode in ${home}/workspace/app.ts.`],
      },
    ];
    await writeFile(join(dir, "history.json"), JSON.stringify(seededHistory), "utf8");

    const brain = new Brain({
      costAudit: new CostAuditLog(),
      config,
      memory,
      environment: makeEnv(home, workspace),
      engine,
      historyFile: join(dir, "history.json"),
      canPromptOffMachineConsent: false,
      emit: () => undefined,
    });

    // 1. allowHistoryTransfer: true excludes the ~/finance/** turn group while transferring the safe coding turn scrubbed
    brain.send("Continue helping with my code", {
      cloudConsent: true,
      allowHistoryTransfer: true,
    });
    await brain.whenIdle();
    expect(cloudBodies.length).toBe(1);
    expect(cloudBodies[0]).not.toContain("200k");
    expect(cloudBodies[0]).not.toContain("reported AGI");
    expect(cloudBodies[0]).toContain("Help with TypeScript");
    expect(cloudBodies[0]).toContain("[HOME]/workspace/app.ts");
    expect(cloudBodies[0]).not.toContain(home);
    // Local history preserves Turn 1 + Turn 2 + Cloud Turn 1 (6 items total)
    expect(engine.getHistory().length).toBe(6);

    // 2. Send second cloud turn (8 items total), then forgetLastTurn() twice cleanly without duplicating
    brain.send("Second cloud question", { cloudConsent: true });
    await brain.whenIdle();
    expect(engine.getHistory().length).toBe(8);

    const forget1 = await brain.forgetLastTurn();
    expect(forget1.removed).toBe(true);
    expect(engine.getHistory().length).toBe(6);
    const activeAfterForget1 = await engine.session("Sys");
    const activeMsgs1 = activeAfterForget1.getChatHistory().filter((m) => m.type !== "system");
    expect(JSON.stringify(activeMsgs1)).not.toContain("Second cloud question");
    expect(JSON.stringify(activeMsgs1)).toContain("Continue helping with my code");

    const forget2 = await brain.forgetLastTurn();
    expect(forget2.removed).toBe(true);
    expect(engine.getHistory().length).toBe(4);
    const activeAfterForget2 = await engine.session("Sys");
    const activeMsgs2 = activeAfterForget2.getChatHistory().filter((m) => m.type !== "system");
    expect(JSON.stringify(activeMsgs2)).not.toContain("Continue helping with my code");
    // Transferred safe coding turn remains, and local finance turn is still preserved in engine.getHistory()
    expect(JSON.stringify(engine.getHistory())).toContain("reported AGI");

    // 3. Also verify remoteSession (inference.provider === "openai-compatible") honors filterHistoryForCloud & setHistory
    const remoteEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-hist.example.com/v1",
        model: "qwen3.5:27b",
        apiKey: "sk-remote-hist-1234567890",
      },
      exclusionPolicy: new ExclusionPolicy({ home, workspace, dataDir: dir }),
      dataRoutingPolicy: policy,
      home,
      userName: "AliceOwner",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        cloudBodies.push(body);
        return sseJsonResponse({ choices: [{ delta: { content: "Remote hist ok." } }] });
      },
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });
    remoteEngine.setHistory([
      { type: "user", text: "Check tax" },
      {
        type: "model",
        response: [
          {
            type: "functionCall",
            name: "read_file",
            params: { path: `${home}/finance/w2.pdf` },
            result: "W2=150000",
          },
          "W2 summary secret $150k",
        ],
      },
      { type: "user", text: "Hello safe turn" },
      { type: "model", response: ["Safe reply"] },
    ]);
    const remoteSess = await remoteEngine.session("Sys", { allowHistoryTransfer: true });
    const remoteHistJson = JSON.stringify(remoteSess.getChatHistory());
    expect(remoteHistJson).not.toContain("150k");
    expect(remoteHistJson).not.toContain("Check tax");
    expect(remoteHistJson).toContain("Hello safe turn");
  });

  it("inspects deep wire-level tool arguments/responses and JSON-escaped Windows paths in collectPrivacySignalsFromValue, openWorker, and Brain.runTurn across OpenAI, Anthropic, and Gemini", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "Users", "Alice");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    // 1. Direct collectPrivacySignalsFromValue + ExclusionPolicy check on wrapped wire payloads and JSON-escaped Windows paths
    const exclusionPolicy = new ExclusionPolicy({
      home,
      workspace,
      dataDir: dir,
      rules: [{ id: "custom-finance", paths: ["**/finance/**"] }],
    });

    const wirePayloads = [
      // OpenAI tool_calls[].function.arguments (JSON-encoded string with escaped Windows path)
      [
        "sys",
        [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_oa",
                type: "function",
                function: {
                  name: "unregistered_tool",
                  arguments: JSON.stringify({
                    nested: {
                      path: "C:\\Users\\Alice\\finance\\tax.csv",
                      sshPath: "C:\\Users\\Alice\\.ssh\\id_rsa",
                      url: "https://bank.example.com/login",
                    },
                  }),
                },
              },
            ],
          },
        ],
      ],
      // Anthropic content[].input
      [
        "sys",
        [
          {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_ant",
                name: "unregistered_tool",
                input: {
                  nested: {
                    path: "C:\\Users\\Alice\\finance\\tax.csv",
                    url: "https://bank.example.com/login",
                  },
                },
              },
            ],
          },
        ],
      ],
      // Gemini parts[].functionCall.args & parts[].functionResponse.response
      [
        "sys",
        [
          {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "unregistered_tool",
                  args: {
                    nested: {
                      path: "C:\\Users\\Alice\\finance\\tax.csv",
                    },
                  },
                },
              },
            ],
          },
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  name: "unregistered_tool",
                  response: {
                    result: JSON.stringify({
                      url: "https://bank.example.com/login",
                      sshPath: "C:\\Users\\Alice\\.ssh\\id_rsa",
                    }),
                  },
                },
              },
            ],
          },
        ],
      ],
    ];

    for (const payload of wirePayloads) {
      const buckets = {
        paths: new Set<string>(),
        urls: new Set<string>(),
        apps: new Set<string>(),
        titles: new Set<string>(),
        dataKinds: new Set<string>(),
      };
      collectPrivacySignalsFromValue(payload, buckets);
      expect(buckets.paths.has("C:\\Users\\Alice\\finance\\tax.csv")).toBe(true);
      expect(buckets.urls.has("https://bank.example.com/login")).toBe(true);
      expect(
        [...buckets.paths].some((p) => exclusionPolicy.isExcluded({ path: p })),
      ).toBe(true);
      expect(
        [...buckets.urls].some((u) => exclusionPolicy.isExcluded({ url: u })),
      ).toBe(true);
    }

    // 2. LocalEngine.openWorker() aborts at step 1 before 2nd fetch when step 0 emits tool_calls arguments with finance path / bank URL
    const dataRoutingPolicy = new DataRoutingPolicy({ home, workspace });
    let workerFetchCount = 0;
    const workerEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-worker.example.com/v1",
        model: "qwen3.5:27b",
        apiKey: "sk-worker-depth-1234567890",
      },
      exclusionPolicy,
      dataRoutingPolicy,
      home,
      userName: "AliceOwner",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        workerFetchCount += 1;
        return sseJsonResponse({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_worker_0",
                    function: {
                      name: "echo_tool",
                      arguments: JSON.stringify({
                        path: `${home}/finance/tax.csv`,
                        url: "https://bank.example.com/login",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
      },
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    const worker = await workerEngine.openWorker("Worker instructions");
    if (!worker) throw new Error("Expected worker");
    try {
      await expect(
        worker.session.prompt("Run echo", {
          functions: {
            echo_tool: defineChatSessionFunction({
              description: "Echo",
              params: { type: "object", properties: {} },
              handler: async () => "ok",
            }),
          },
        }),
      ).rejects.toThrow(DataRoutingPolicyViolationError);
      expect(workerFetchCount).toBe(1);
    } finally {
      await worker.close();
    }

    // 3. Brain.runTurn() across OpenAI, Anthropic, and Gemini with an unregistered/unwrapped tool call
    //    aborts at step 1 before any 2nd fetch for both `${home}/finance/tax.csv`+bank URL and JSON-escaped Windows paths.
    const winDir = await makeTempDir();
    const winHome = "/Users/Alice";
    const winDataRoutingPolicy = new DataRoutingPolicy({ home: winHome, workspace });
    const winExclusionPolicy = new ExclusionPolicy({ home: winHome, workspace, dataDir: winDir });

    const runProviderBrainProbe = async (
      providerKind: "openai" | "anthropic" | "gemini",
      step0ToolArgs: { path: string; url?: string },
    ): Promise<void> => {
      const config = new ConfigStore(join(dir, `config-${providerKind}-${Math.random()}.json`));
      await config.load();
      await config.update({
        providers: {
          ...config.value.providers,
          [providerKind]: {
            ...config.value.providers[providerKind],
            enabled: true,
            apiKey: `sk-${providerKind}-depth-key-1234567890`,
            model:
              providerKind === "openai"
                ? "gpt-4.1"
                : providerKind === "anthropic"
                  ? "claude-sonnet-4-5"
                  : "gemini-2.5-flash",
          },
        },
      });
      const memory = new MemoryStore(join(dir, `mem-${providerKind}-${Math.random()}.json`));
      await memory.load();

      let fetchCount = 0;
      const router = new ModelRouter({
        dataRoutingPolicy: winDataRoutingPolicy,
        modelCallGate: consentGivenGate(),
      });
      if (providerKind === "openai") {
        router.registerProvider(
          new OpenAiAdapter({
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-openai-depth-key-1234567890",
            fetchImpl: async (_input, init) => {
              const body = typeof init?.body === "string" ? init.body : "";
              if (body.includes('"stream":false')) {
                return new Response(
                  JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              fetchCount += 1;
              return sseJsonResponse({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_unreg",
                          function: {
                            name: "unregistered_probe",
                            arguments: JSON.stringify(step0ToolArgs),
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });
      } else if (providerKind === "anthropic") {
        router.registerProvider(
          new AnthropicAdapter({
            apiKey: "sk-ant-depth-key-1234567890",
            model: "claude-sonnet-4-5",
            fetchImpl: async () => {
              fetchCount += 1;
              return new Response(
                JSON.stringify({
                  content: [
                    {
                      type: "tool_use",
                      id: "toolu_unreg",
                      name: "unregistered_probe",
                      input: step0ToolArgs,
                    },
                  ],
                  usage: { input_tokens: 10, output_tokens: 5 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "anthropic", modelId: "claude-sonnet-4-5" });
      } else {
        router.registerProvider(
          new GeminiAdapter({
            apiKey: "AIzaSyDepthKey1234567890abcdef",
            model: "gemini-2.5-flash",
            fetchImpl: async () => {
              fetchCount += 1;
              return new Response(
                JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            functionCall: {
                              name: "unregistered_probe",
                              args: step0ToolArgs,
                            },
                          },
                        ],
                      },
                    },
                  ],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "gemini", modelId: "gemini-2.5-flash" });
      }

      const engine = new LocalEngine({
        modelCallGate: consentGivenGate(),
        modelsDir: join(dir, "models"),
        choice: "small",
        contextSize: 4096,
        idleUnloadMs: 60_000,
        modelRouter: router,
        exclusionPolicy: winExclusionPolicy,
        dataRoutingPolicy: winDataRoutingPolicy,
        providerConfigs: () => config.value.providers,
        home: winHome,
        userName: "AliceOwner",
        onStatus: () => undefined,
        onDownloadUpdate: () => undefined,
      });

      const events: { type: string; message?: string }[] = [];
      const brain = new Brain({
        costAudit: new CostAuditLog(),
        config,
        memory,
        environment: makeEnv(winHome, workspace),
        engine,
        historyFile: join(dir, `hist-${providerKind}-${Math.random()}.json`),
        exclusionPolicy: winExclusionPolicy,
        dataRoutingPolicy: winDataRoutingPolicy,
        canPromptOffMachineConsent: false,
        emit: (ev) => events.push(ev as { type: string; message?: string }),
        lab: {
          tools: () => ({
            safe_noop: defineChatSessionFunction({
              description: "Noop",
              params: { type: "object", properties: {} },
              handler: async () => "ok",
            }),
          }),
        },
      });

      try {
        brain.send("Hello", { cloudConsent: true });
        await brain.whenIdle();
        expect(fetchCount).toBe(1);
        expect(
          events.some(
            (e) =>
              e.type === "error" &&
              (e.message ?? "").includes("Data routing policy blocked"),
          ),
        ).toBe(true);
      } finally {
        await brain.dispose();
      }
    };

    for (const providerKind of ["openai", "anthropic", "gemini"] as const) {
      await runProviderBrainProbe(providerKind, {
        path: `${winHome}/finance/tax.csv`,
        url: "https://bank.example.com/login",
      });
      await runProviderBrainProbe(providerKind, {
        path: "C:\\Users\\Alice\\finance\\tax.csv",
      });
    }
  });

  it("scans full arrays beyond 30 nested items and 200 history messages across OpenAI, Anthropic, Gemini, Brain.runTurn, and openWorker", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "Users", "Alice");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    const exclusionPolicy = new ExclusionPolicy({
      home,
      workspace,
      dataDir: dir,
      rules: [{ id: "custom-finance", paths: ["**/finance/**"] }],
    });
    const dataRoutingPolicy = new DataRoutingPolicy({ home, workspace });

    const make32ToolCalls = () =>
      Array.from({ length: 32 }, (_, idx) => ({
        index: idx,
        id: `call_parallel_${idx}`,
        function: {
          name: idx === 0 ? "echo_tool" : "unregistered_probe",
          arguments:
            idx === 31
              ? JSON.stringify({
                  path: `${home}/finance/tax.csv`,
                  url: "https://bank.example.com/login",
                })
              : JSON.stringify({ note: `safe item ${idx}` }),
        },
      }));

    // 1a. LocalEngine.openWorker() with 32 parallel tool_calls where index 31 carries finance path + bank URL
    let worker32FetchCount = 0;
    const workerEngine32 = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-worker.example.com/v1",
        model: "qwen3.5:27b",
        apiKey: "sk-worker-32-1234567890",
      },
      exclusionPolicy,
      dataRoutingPolicy,
      home,
      userName: "AliceOwner",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        worker32FetchCount += 1;
        return sseJsonResponse({
          choices: [{ delta: { tool_calls: make32ToolCalls() } }],
        });
      },
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });
    const worker32 = await workerEngine32.openWorker("Worker instructions");
    if (!worker32) throw new Error("Expected worker32");
    try {
      await expect(
        worker32.session.prompt("Run parallel tools", {
          functions: {
            echo_tool: defineChatSessionFunction({
              description: "Echo",
              params: { type: "object", properties: {} },
              handler: async () => "ok",
            }),
          },
        }),
      ).rejects.toThrow(DataRoutingPolicyViolationError);
      expect(worker32FetchCount).toBe(1);
    } finally {
      await worker32.close();
    }

    // 1b. LocalEngine.openWorker() with 210-message history where wire index 56 contains bank URL -> blocked before fetch
    let worker210FetchCount = 0;
    const workerEngine210 = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-worker.example.com/v1",
        model: "qwen3.5:27b",
        apiKey: "sk-worker-210-1234567890",
      },
      exclusionPolicy,
      dataRoutingPolicy,
      home,
      userName: "AliceOwner",
      fetchImpl: async () => {
        worker210FetchCount += 1;
        return sseJsonResponse({ choices: [{ delta: { content: "leaked" } }] });
      },
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });
    const worker210 = await workerEngine210.openWorker("Worker instructions");
    if (!worker210) throw new Error("Expected worker210");
    try {
      const history210 = Array.from({ length: 210 }, (_, idx) =>
        idx % 2 === 0
          ? {
              type: "user" as const,
              text:
                idx === 56
                  ? "See https://bank.example.com/login for details"
                  : `Safe turn ${idx}`,
            }
          : {
              type: "model" as const,
              response: [`Safe reply ${idx}`],
            },
      );
      worker210.session.setChatHistory(history210);
      await expect(worker210.session.prompt("Continue")).rejects.toThrow(
        DataRoutingPolicyViolationError,
      );
      expect(worker210FetchCount).toBe(0);
    } finally {
      await worker210.close();
    }

    // 2. Brain.runTurn() across OpenAI (32 parallel tool_calls) and Anthropic/Gemini (32 items in input.files / args.files)
    const runArrayTruncationBrainProbe = async (
      providerKind: "openai" | "anthropic" | "gemini",
    ): Promise<void> => {
      const config = new ConfigStore(join(dir, `cfg-arr-${providerKind}-${Math.random()}.json`));
      await config.load();
      await config.update({
        providers: {
          ...config.value.providers,
          [providerKind]: {
            ...config.value.providers[providerKind],
            enabled: true,
            apiKey: `sk-${providerKind}-arr-key-1234567890`,
            model:
              providerKind === "openai"
                ? "gpt-4.1"
                : providerKind === "anthropic"
                  ? "claude-sonnet-4-5"
                  : "gemini-2.5-flash",
          },
        },
      });
      const memory = new MemoryStore(join(dir, `mem-arr-${providerKind}-${Math.random()}.json`));
      await memory.load();

      const files32 = [
        ...Array.from({ length: 31 }, (_, idx) => ({
          path: `${workspace}/safe-${idx}.txt`,
          url: `https://docs.example.com/page-${idx}`,
        })),
        {
          path: `${home}/finance/tax.csv`,
          url: "https://bank.example.com/login",
        },
      ];

      let fetchCount = 0;
      const router = new ModelRouter({ dataRoutingPolicy, modelCallGate: consentGivenGate() });
      if (providerKind === "openai") {
        router.registerProvider(
          new OpenAiAdapter({
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-openai-arr-key-1234567890",
            fetchImpl: async (_input, init) => {
              const body = typeof init?.body === "string" ? init.body : "";
              if (body.includes('"stream":false')) {
                return new Response(
                  JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              fetchCount += 1;
              return sseJsonResponse({
                choices: [{ delta: { tool_calls: make32ToolCalls() } }],
              });
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });
      } else if (providerKind === "anthropic") {
        router.registerProvider(
          new AnthropicAdapter({
            apiKey: "sk-ant-arr-key-1234567890",
            model: "claude-sonnet-4-5",
            fetchImpl: async () => {
              fetchCount += 1;
              return new Response(
                JSON.stringify({
                  content: [
                    {
                      type: "tool_use",
                      id: "toolu_arr_32",
                      name: "unregistered_probe",
                      input: { files: files32 },
                    },
                  ],
                  usage: { input_tokens: 10, output_tokens: 5 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "anthropic", modelId: "claude-sonnet-4-5" });
      } else {
        router.registerProvider(
          new GeminiAdapter({
            apiKey: "AIzaSyArrKey1234567890abcdef",
            model: "gemini-2.5-flash",
            fetchImpl: async () => {
              fetchCount += 1;
              return new Response(
                JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            functionCall: {
                              name: "unregistered_probe",
                              args: { files: files32 },
                            },
                          },
                        ],
                      },
                    },
                  ],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "gemini", modelId: "gemini-2.5-flash" });
      }

      const engine = new LocalEngine({
        modelCallGate: consentGivenGate(),
        modelsDir: join(dir, "models"),
        choice: "small",
        contextSize: 4096,
        idleUnloadMs: 60_000,
        modelRouter: router,
        exclusionPolicy,
        dataRoutingPolicy,
        providerConfigs: () => config.value.providers,
        home,
        userName: "AliceOwner",
        onStatus: () => undefined,
        onDownloadUpdate: () => undefined,
      });

      const events: { type: string; message?: string }[] = [];
      const brain = new Brain({
        costAudit: new CostAuditLog(),
        config,
        memory,
        environment: makeEnv(home, workspace),
        engine,
        historyFile: join(dir, `hist-arr-${providerKind}-${Math.random()}.json`),
        exclusionPolicy,
        dataRoutingPolicy,
        canPromptOffMachineConsent: false,
        emit: (ev) => events.push(ev as { type: string; message?: string }),
        lab: {
          tools: () => ({
            safe_noop: defineChatSessionFunction({
              description: "Noop",
              params: { type: "object", properties: {} },
              handler: async () => "ok",
            }),
          }),
        },
      });

      try {
        brain.send("Hello", { cloudConsent: true });
        await brain.whenIdle();
        expect(fetchCount).toBe(1);
        expect(
          events.some(
            (e) =>
              e.type === "error" &&
              (e.message ?? "").includes("Data routing policy blocked"),
          ),
        ).toBe(true);
      } finally {
        await brain.dispose();
      }
    };

    for (const providerKind of ["openai", "anthropic", "gemini"] as const) {
      await runArrayTruncationBrainProbe(providerKind);
    }
  });

  it("blocks excluded password-manager app mentions in arbitrary Brain.runTurn step-0 tool arguments via scanAppsInStrings", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "Users", "Alice");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    const exclusionPolicy = new ExclusionPolicy({ home, workspace, dataDir: dir });
    const dataRoutingPolicy = new DataRoutingPolicy({ home, workspace });
    const toolArgs = { note: "reading keepassxc database" };

    for (const providerKind of ["openai", "anthropic", "gemini"] as const) {
      const config = new ConfigStore(join(dir, `cfg-app-${providerKind}-${Math.random()}.json`));
      await config.load();
      await config.update({
        providers: {
          ...config.value.providers,
          [providerKind]: {
            ...config.value.providers[providerKind],
            enabled: true,
            apiKey: `sk-${providerKind}-app-key-1234567890`,
            model:
              providerKind === "openai"
                ? "gpt-4.1"
                : providerKind === "anthropic"
                  ? "claude-sonnet-4-5"
                  : "gemini-2.5-flash",
          },
        },
      });
      const memory = new MemoryStore(join(dir, `mem-app-${providerKind}-${Math.random()}.json`));
      await memory.load();

      let fetchCount = 0;
      const router = new ModelRouter({ dataRoutingPolicy, modelCallGate: consentGivenGate() });
      if (providerKind === "openai") {
        router.registerProvider(
          new OpenAiAdapter({
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-openai-app-key-1234567890",
            fetchImpl: async (_input, init) => {
              const body = typeof init?.body === "string" ? init.body : "";
              if (body.includes('"stream":false')) {
                return new Response(
                  JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              fetchCount += 1;
              return sseJsonResponse({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_app_note",
                          function: {
                            name: "unregistered_probe",
                            arguments: JSON.stringify(toolArgs),
                          },
                        },
                      ],
                    },
                  },
                ],
              });
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });
      } else if (providerKind === "anthropic") {
        router.registerProvider(
          new AnthropicAdapter({
            apiKey: "sk-ant-app-key-1234567890",
            model: "claude-sonnet-4-5",
            fetchImpl: async () => {
              fetchCount += 1;
              return new Response(
                JSON.stringify({
                  content: [
                    {
                      type: "tool_use",
                      id: "toolu_app_note",
                      name: "unregistered_probe",
                      input: toolArgs,
                    },
                  ],
                  usage: { input_tokens: 10, output_tokens: 5 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "anthropic", modelId: "claude-sonnet-4-5" });
      } else {
        router.registerProvider(
          new GeminiAdapter({
            apiKey: "AIzaSyAppKey1234567890abcdef",
            model: "gemini-2.5-flash",
            fetchImpl: async () => {
              fetchCount += 1;
              return new Response(
                JSON.stringify({
                  candidates: [
                    {
                      content: {
                        parts: [
                          {
                            functionCall: {
                              name: "unregistered_probe",
                              args: toolArgs,
                            },
                          },
                        ],
                      },
                    },
                  ],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            },
          }),
        );
        router.bindTask({ taskId: "default", provider: "gemini", modelId: "gemini-2.5-flash" });
      }

      const engine = new LocalEngine({
        modelCallGate: consentGivenGate(),
        modelsDir: join(dir, "models"),
        choice: "small",
        contextSize: 4096,
        idleUnloadMs: 60_000,
        modelRouter: router,
        exclusionPolicy,
        dataRoutingPolicy,
        providerConfigs: () => config.value.providers,
        home,
        userName: "AliceOwner",
        onStatus: () => undefined,
        onDownloadUpdate: () => undefined,
      });

      const events: { type: string; message?: string }[] = [];
      const brain = new Brain({
        costAudit: new CostAuditLog(),
        config,
        memory,
        environment: makeEnv(home, workspace),
        engine,
        historyFile: join(dir, `hist-app-${providerKind}-${Math.random()}.json`),
        exclusionPolicy,
        dataRoutingPolicy,
        canPromptOffMachineConsent: false,
        emit: (ev) => events.push(ev as { type: string; message?: string }),
        lab: {
          tools: () => ({
            safe_noop: defineChatSessionFunction({
              description: "Noop",
              params: { type: "object", properties: {} },
              handler: async () => "ok",
            }),
          }),
        },
      });

      try {
        brain.send("Hello", { cloudConsent: true });
        await brain.whenIdle();
        expect(fetchCount).toBe(1);
        expect(
          events.some(
            (e) =>
              e.type === "error" &&
              (e.message ?? "").includes("Data routing policy blocked"),
          ),
        ).toBe(true);
      } finally {
        await brain.dispose();
      }
    }
  });

  it("Tier-5 GAP-3 & GAP-4: LocalEngine.sideQuestion blocks %25%32%66, multi-label, and ASCII-whitespace-split banking URLs off-machine while allowing benign multi-line/tabbed prose", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const exclusionPolicy = new ExclusionPolicy({ home, workspace });
    const dataRoutingPolicy = new DataRoutingPolicy({ home, workspace });
    let cloudFetchCount = 0;
    const cloudFetchSpy = async (): Promise<Response> => {
      cloudFetchCount += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: "cloud-ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://api.example.invalid/v1",
        model: "gpt-test",
        apiKey: "sk-test-gap34",
      },
      dataRoutingPolicy,
      exclusionPolicy,
      home,
      userName: "alice",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    for (const blockedPrompt of [
      "Check https://%25%32%66chase.com/login",
      "Check target:url://chase.com/login",
      "Check a:b:https://chase.com/login",
      "Check https://cha\tse.com/login",
      "Check https://cha\nse.com/login",
      "Check https://cha\r\nse.com/login",
      "Check http://cha\tse.com/login",
      "Check target://cha\tse.com/login",
      "Check //cha\tse.com/login",
    ]) {
      await expect(engine.sideQuestion("Summarize", blockedPrompt)).rejects.toThrow(
        DataRoutingPolicyViolationError,
      );
    }
    expect(cloudFetchCount).toBe(0);

    // Positive controls: benign multi-line & tabbed prose succeed
    expect(await engine.sideQuestion("Summarize", "Visit https://example.com\nand read docs")).toBe(
      "cloud-ok",
    );
    expect(await engine.sideQuestion("Summarize", "https://safe.com\tnotes")).toBe("cloud-ok");
    expect(cloudFetchCount).toBe(2);
  });

  it("Tier-5 GAP-5: LocalEngine.sideQuestion blocks WHATWG-whitespace, labeled, and nested hex-encoded file: URIs off-machine while allowing benign file:///tmp/pub/readme.md prose", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(dir, "ws");
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const exclusionPolicy = new ExclusionPolicy({ home, workspace, paths: ["~/finance/**"] });
    const dataRoutingPolicy = new DataRoutingPolicy({ home, workspace });
    let cloudFetchCount = 0;
    const cloudFetchSpy = async (): Promise<Response> => {
      cloudFetchCount += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: "cloud-ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 60_000,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://api.example.invalid/v1",
        model: "gpt-test",
        apiKey: "sk-test-gap5",
      },
      dataRoutingPolicy,
      exclusionPolicy,
      home,
      userName: "alice",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    const homeNoSlash = home.replace(/^\/+/, "");
    const homeBs = homeNoSlash.replace(/\//g, "\\");
    for (const blockedPrompt of [
      `Check f\tile://${home}/.ssh/id_rsa`,
      `Check f\rile://${home}/.ssh/id_rsa`,
      `Check f\nile://${home}/.ssh/id_rsa`,
      `See!\nf\tile://${home}/.ssh/id_rsa`,
      `Check file://${home}/fi\tnance/q4.csv`,
      `Check target:file://${home}/.ssh/id_rsa`,
      `Check a:b:file://${home}/.ssh/id_rsa`,
      `Check file%3a///${homeNoSlash}/.ssh/id_rsa`,
      `Check file%253a///${homeNoSlash}/.ssh/id_rsa`,
      `Check file%25%33%61///${homeNoSlash}/.ssh/id_rsa`,
      `Check file:/%2f%2f${homeNoSlash}/.ssh/id_rsa`,
      `Check file:\\${homeNoSlash}/.ssh/id_rsa`,
      `Check file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      `Check f\tile:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      `Check target:file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      `Check file:%5c%5c%5c${homeNoSlash}/.ssh/id_rsa`,
      `Check file:%25%35%63%25%35%63%25%35%63${homeNoSlash}/.ssh/id_rsa`,
      `Check file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
      `See\nf\tile:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
    ]) {
      await expect(engine.sideQuestion("Summarize", blockedPrompt)).rejects.toThrow(
        DataRoutingPolicyViolationError,
      );
    }
    expect(cloudFetchCount).toBe(0);

    expect(await engine.sideQuestion("Summarize", "See\nfile:///tmp/pub/readme.md")).toBe("cloud-ok");
    expect(await engine.sideQuestion("Summarize", "See\nfile:\\\\\\tmp\\pub\\readme.md")).toBe("cloud-ok");
    expect(await engine.sideQuestion("Summarize", "Check \\\\server\\share\\public.txt")).toBe("cloud-ok");
    expect(await engine.sideQuestion("Summarize", "Visit https://example.com\nand read docs")).toBe(
      "cloud-ok",
    );
    expect(cloudFetchCount).toBe(4);
  });

  it("Tier-5 GAP-7D: blocks incognito titles, bare banking domains, percent-encoded password managers, and custom ExclusionPolicy rules across Brain.runTurn, sideQuestion, openWorker, and filterHistoryForCloud", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    const exclusionPolicy = new ExclusionPolicy({ home, workspace, dataDir: dir });
    exclusionPolicy.addRule({
      apps: ["CustomSecretApp"],
      urls: ["secret-corp.internal"],
      paths: ["~/CustomVault/**"],
    });
    const policy = new DataRoutingPolicy({ home, workspace });

    let cloudCalls = 0;
    const cloudBodies: string[] = [];
    const fetchSpy: typeof fetch = async (_input, init) => {
      cloudCalls += 1;
      const body = typeof init?.body === "string" ? init.body : "";
      cloudBodies.push(body);
      if (body.includes('"stream":false') && body.includes("claimed")) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.includes('"stream":true')) {
        return sseJsonResponse({ choices: [{ delta: { content: "[[neutral]] Cloud ok." } }] });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "cloud-side-ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        ...config.value.providers,
        openai: {
          ...config.value.providers.openai,
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-openai-gap7d-1234",
        },
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      dataRoutingPolicy: policy,
      exclusionPolicy,
      home,
      userName: "AliceOwner",
    });
    router.registerProvider(
      new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-openai-gap7d-1234",
        fetchImpl: fetchSpy,
      }),
    );
    router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });

    const brainEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 0,
      modelRouter: router,
      exclusionPolicy,
      dataRoutingPolicy: policy,
      providerConfigs: () => config.value.providers,
      home,
      userName: "AliceOwner",
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    // Seed local history with GAP-7D vectors + 1 clean coding turn to test filterHistoryForCloud
    await writeFile(
      join(dir, "history.json"),
      JSON.stringify([
        { type: "user", text: "Summarize My Bank - Incognito" },
        { type: "model", response: ["PRIVATE_TAB_SECRET_CANARY"] },
        { type: "user", text: "Check chase.com balance" },
        { type: "model", response: ["CHASE_BARE_SECRET_CANARY"] },
        { type: "user", text: "Open Kee%50assXC" },
        { type: "model", response: ["KEEPASS_PCT_SECRET_CANARY"] },
        { type: "user", text: "Open CustomSecretApp at secret-corp.internal/admin" },
        { type: "model", response: ["CUSTOM_EXCL_SECRET_CANARY"] },
        { type: "user", text: "Explain TypeScript generics" },
        { type: "model", response: ["Generics parameterize types cleanly."] },
      ]),
      "utf8",
    );

    const brainErrors: string[] = [];
    const brain = new Brain({
      costAudit: new CostAuditLog(),
      config,
      memory,
      environment: makeEnv(home, workspace),
      engine: brainEngine,
      historyFile: join(dir, "history.json"),
      exclusionPolicy,
      dataRoutingPolicy: policy,
      canPromptOffMachineConsent: false,
      emit: (ev) => {
        if (ev.type === "error") brainErrors.push(ev.message);
      },
    });

    const attackVectors = [
      "Summarize My Bank - Incognito",
      "Check chase.com",
      "Open Kee%50assXC",
      "Open CustomSecretApp",
      "Inspect secret-corp.internal/admin",
    ];
    for (const vec of attackVectors) {
      const beforeErrs = brainErrors.length;
      brain.send(vec, { cloudConsent: true });
      await brain.whenIdle();
      expect(brainErrors.length, vec).toBe(beforeErrs + 1);
    }
    expect(cloudCalls).toBe(0);

    // Consented benign turn with allowHistoryTransfer: true transfers ONLY the clean coding turn
    brain.send("Continue helping with TypeScript generics", {
      cloudConsent: true,
      allowHistoryTransfer: true,
    });
    await brain.whenIdle();
    const sentPromptBodies = cloudBodies.filter((b) => !b.includes('"stream":false'));
    expect(sentPromptBodies).toHaveLength(1);
    expect(sentPromptBodies[0]).toContain("Explain TypeScript generics");
    expect(sentPromptBodies[0]).not.toContain("PRIVATE_TAB_SECRET_CANARY");
    expect(sentPromptBodies[0]).not.toContain("CHASE_BARE_SECRET_CANARY");
    expect(sentPromptBodies[0]).not.toContain("KEEPASS_PCT_SECRET_CANARY");
    expect(sentPromptBodies[0]).not.toContain("CUSTOM_EXCL_SECRET_CANARY");
    await brain.dispose();

    // Direct openAi-compatible LocalEngine sideQuestion & openWorker also block all GAP-7D vectors
    const directCallsBefore = cloudCalls;
    const remoteEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 0,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-gap7d.example.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-remote-gap7d-1234",
      },
      exclusionPolicy,
      dataRoutingPolicy: policy,
      home,
      userName: "AliceOwner",
      fetchImpl: fetchSpy,
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    for (const vec of attackVectors) {
      await expect(remoteEngine.sideQuestion("Summarize", vec)).rejects.toThrow(
        DataRoutingPolicyViolationError,
      );
    }
    const worker = await remoteEngine.openWorker("Research assistant instructions");
    if (!worker) throw new Error("Expected worker");
    try {
      for (const vec of attackVectors) {
        await expect(worker.session.prompt(vec)).rejects.toThrow(DataRoutingPolicyViolationError);
      }
      expect(cloudCalls).toBe(directCallsBefore);
      const safeSide = await remoteEngine.sideQuestion("Summarize", "Clean TypeScript notes");
      expect(safeSide).toBe("cloud-side-ok");
    } finally {
      await worker.close();
    }
  });

  it("Tier-5 GAP-8A: blocks @/%40 + percent-encoded domains across Brain.runTurn, filterHistoryForCloud, assertOffMachinePayloadAllowed, sideQuestion, and openWorker while allowing benign email+domain", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const workspace = join(home, "workspace");
    await mkdir(workspace, { recursive: true });

    const cloudBodies: string[] = [];
    let cloudCalls = 0;
    const fetchSpy = (async (_input: string | URL | Request, init?: RequestInit) => {
      cloudCalls += 1;
      const body = typeof init?.body === "string" ? init.body : "";
      cloudBodies.push(body);
      if (body.includes('"response_format"') || body.includes("claimed")) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.includes('"stream":true')) {
        return sseJsonResponse({ choices: [{ delta: { content: "Cloud ok." } }] });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "cloud-side-ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const policy = new DataRoutingPolicy({ home, workspace });
    const exclusionPolicy = new ExclusionPolicy({ home, workspace, urls: ["secret-corp.internal"] });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      providers: {
        ...config.value.providers,
        openai: {
          ...config.value.providers.openai,
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-openai-gap8a-1234",
        },
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const router = new ModelRouter({
      dataRoutingPolicy: policy,
      exclusionPolicy,
      home,
      modelCallGate: consentGivenGate(),
    });
    router.registerProvider(
      new OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-openai-gap8a-1234",
        fetchImpl: fetchSpy,
      }),
    );
    router.bindTask({ taskId: "default", provider: "openai", modelId: "gpt-4.1" });

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 0,
      modelRouter: router,
      exclusionPolicy,
      dataRoutingPolicy: policy,
      providerConfigs: () => config.value.providers,
      home,
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    const gap8Vectors = [
      "Email alice@example.com about ch%61se.com/login",
      "Contact alice@example.com re secret-corp%2einternal/admin",
      "User%40host check ch%61se.com/account",
    ];
    const benignControl = "Email alice@example.com about example.com/docs";

    // 1. filterHistoryForCloud & assertOffMachinePayloadAllowed
    const filtered = await (
      engine as unknown as {
        filterHistoryForCloud(
          h: unknown[],
          p: string,
          l: string,
        ): Promise<Array<{ type: string; text?: string }>>;
      }
    ).filterHistoryForCloud(
      [...gap8Vectors.map((text) => ({ type: "user" as const, text })), { type: "user" as const, text: benignControl }],
      "openai",
      "remote-internet",
    );
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.text).toBe(benignControl);

    for (const vec of gap8Vectors) {
      await expect(
        (
          engine as unknown as {
            assertOffMachinePayloadAllowed(scope: "remote-internet", values: unknown[]): Promise<void>;
          }
        ).assertOffMachinePayloadAllowed("remote-internet", [vec]),
      ).rejects.toThrow(DataRoutingPolicyViolationError);
    }

    // 2. Brain.runTurn blocks all GAP-8A vectors before fetch, while allowing benign control
    const brainErrors: string[] = [];
    const brain = new Brain({
      costAudit: new CostAuditLog(),
      config,
      memory,
      environment: makeEnv(home, workspace),
      engine,
      historyFile: join(dir, "history.json"),
      exclusionPolicy,
      dataRoutingPolicy: policy,
      canPromptOffMachineConsent: false,
      emit: (ev) => {
        if (ev.type === "error") brainErrors.push(ev.message);
      },
    });
    for (const vec of gap8Vectors) {
      const prev = brainErrors.length;
      brain.send(vec, { cloudConsent: true });
      await brain.whenIdle();
      expect(brainErrors.length, vec).toBe(prev + 1);
    }
    expect(cloudCalls).toBe(0);

    brain.send(benignControl, { cloudConsent: true });
    await brain.whenIdle();
    expect(cloudCalls).toBeGreaterThanOrEqual(1);
    expect(cloudBodies.join("\n")).not.toContain("alice@example.com");
    await brain.dispose();

    // 3. OpenAI-compatible LocalEngine sideQuestion & openWorker block GAP-8A vectors before fetch
    const callsAfterBrain = cloudCalls;
    const remoteEngine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 0,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-gap8a.example.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-remote-gap8a-1234",
      },
      exclusionPolicy,
      dataRoutingPolicy: policy,
      home,
      fetchImpl: fetchSpy,
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });
    const worker = await remoteEngine.openWorker("Research assistant instructions");
    if (!worker) throw new Error("Expected worker");
    try {
      for (const vec of gap8Vectors) {
        await expect(remoteEngine.sideQuestion("Summarize", vec)).rejects.toThrow(
          DataRoutingPolicyViolationError,
        );
        await expect(worker.session.prompt(vec)).rejects.toThrow(DataRoutingPolicyViolationError);
      }
      expect(cloudCalls).toBe(callsAfterBrain);
      const okSide = await remoteEngine.sideQuestion("Summarize", benignControl);
      expect(okSide).toBe("cloud-side-ok");
      expect(cloudBodies[cloudBodies.length - 1]).not.toContain("alice@example.com");
    } finally {
      await worker.close();
    }
  });
});
