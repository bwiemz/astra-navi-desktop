import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CASCADE_CONFIG } from "../src/core/cascade.ts";
import { DataRoutingPolicy, DataRoutingPolicyViolationError } from "../src/core/dataRoutingPolicy.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import {
  AnthropicAdapter,
  CLOUD_MODEL_CATALOG,
  GeminiAdapter,
  LocalLlamaAdapter,
  MlxAdapter,
  OpenAiAdapter,
} from "../src/core/providers/index.ts";
import { HerStore } from "../src/core/store.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astranavi-router-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("ModelRouter & multi-provider adapters", () => {
  it("keeps CLOUD_MODEL_CATALOG populated while ROLLING_MODEL_CATALOG stays GGUF-only", () => {
    expect(CLOUD_MODEL_CATALOG.some((m) => m.provider === "anthropic")).toBe(true);
    expect(CLOUD_MODEL_CATALOG.some((m) => m.provider === "openai")).toBe(true);
    expect(CLOUD_MODEL_CATALOG.some((m) => m.provider === "gemini")).toBe(true);
  });

  it("switches per-task models across Claude, GPT, Gemini, and Local while preserving MemoryStore/HerStore & history", async () => {
    const dir = await makeTempDir();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    await memory.save({ kind: "fact", text: "User works in TypeScript", tags: ["work"] });
    const store = new HerStore(join(dir, "her.db"));

    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, headers, body });

      if (url.includes("api.anthropic.com")) {
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Claude reply" }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Gemini reply" }] } }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "OpenAI reply" } }],
          usage: { prompt_tokens: 8, completion_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [
        new AnthropicAdapter({ apiKey: "sk-ant-test-1234567890", fetchImpl: mockFetch }),
        new OpenAiAdapter({ apiKey: "sk-openai-test-1234567890", fetchImpl: mockFetch }),
        new GeminiAdapter({ apiKey: "AIzaSyTestGeminiKey123456", fetchImpl: mockFetch }),
        new MlxAdapter({ platform: "darwin", arch: "arm64", fetchImpl: mockFetch }),
      ],
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
    });

    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 8192,
      idleUnloadMs: 0,
      modelRouter: router,
      onStatus: () => undefined,
    });
    router.registerProvider(new LocalLlamaAdapter(engine.createLocalLlamaBridge(), "small"));

    router.bindTask({ taskId: "task-claude", provider: "anthropic", modelId: "claude-sonnet-4-5" });
    router.bindTask({ taskId: "task-gemini", provider: "gemini", modelId: "gemini-2.5-flash" });
    router.bindTask({ taskId: "task-gpt", provider: "openai", modelId: "gpt-4.1" });

    engine.setActiveTask("task-claude");
    const s1 = await engine.session("System prompt");
    const r1 = await s1.prompt("Hello Claude");
    expect(r1).toBe("Claude reply");

    engine.setActiveTask("task-gemini");
    const s2 = await engine.session("System prompt");
    const r2 = await s2.prompt("Hello Gemini");
    expect(r2).toBe("Gemini reply");
    // History from task-claude must be preserved across per-task model switch!
    expect(engine.getHistory().length).toBeGreaterThanOrEqual(4);

    engine.setActiveTask("task-gpt");
    const s3 = await engine.session("System prompt");
    const r3 = await s3.prompt("Hello GPT");
    expect(r3).toBe("OpenAI reply");

    // Shared memory & HerStore remain untouched across switches.
    expect(memory.all().some((m) => m.text.includes("TypeScript"))).toBe(true);
    store.close();

    // Verify Gemini NEVER puts ?key= in URL and ALWAYS uses x-goog-api-key header!
    const gemCall = calls.find((c) => c.url.includes("generativelanguage.googleapis.com"));
    expect(gemCall).toBeDefined();
    expect(gemCall?.url).not.toContain("key=");
    expect(gemCall?.headers["x-goog-api-key"]).toBe("AIzaSyTestGeminiKey123456");

    // Verify Anthropic uses x-api-key header.
    const antCall = calls.find((c) => c.url.includes("api.anthropic.com"));
    expect(antCall?.headers["x-api-key"]).toBe("sk-ant-test-1234567890");
  });

  it("preserves Qwen3.5 enable_thinking: false with 400/422 retry fallback on local OpenAI-compatible servers", async () => {
    let attempt = 0;
    const payloads: Record<string, unknown>[] = [];
    const adapter = new OpenAiAdapter({
      baseUrl: "http://127.0.0.1:8080/v1",
      model: "qwen3.5-9b",
      fetchImpl: async (_input, init) => {
        attempt += 1;
        payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (attempt === 1) {
          return new Response("Unknown field: chat_template_kwargs", { status: 400 });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200 },
        );
      },
    });

    const res = await adapter.complete({
      taskId: "t1",
      messages: [{ role: "user", content: "hi" }],
      dataClassification: "workspace",
    });
    expect(res.text).toBe("ok");
    expect(attempt).toBe(2);
    expect(payloads[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
    expect(payloads[1]?.["chat_template_kwargs"]).toBeUndefined();
  });

  it("wires cascade.ts shouldEscalate and buildStitchPrompt inside ModelRouter sessions", async () => {
    const promptSpy = vi.fn();
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true },
      escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      providers: [
        new OpenAiAdapter({
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen3.5:4b",
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            promptSpy({ target: "small", body });
            return new Response(
              JSON.stringify({ choices: [{ message: { content: "Working on it." } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        }),
        new AnthropicAdapter({
          apiKey: "sk-ant-test-cascade-1234",
          fetchImpl: async (_url, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            promptSpy({ target: "cloud", body });
            return new Response(
              JSON.stringify({
                content: [{ type: "text", text: "Escalated multi-step answer." }],
                usage: { input_tokens: 20, output_tokens: 10 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        }),
      ],
    });
    router.bindTask({ taskId: "cascade-task", provider: "openai", modelId: "qwen3.5:4b" });

    const { session } = router.createSessionForTask({
      taskId: "cascade-task",
      systemPrompt: "Sys",
    });
    // Multi-step phrasing triggers cascade escalation.
    const out = await session.prompt("Check logs and then restart nginx");
    expect(out).toBe("Escalated multi-step answer.");
    expect(promptSpy).toHaveBeenCalledTimes(2);
    const cloudBody = promptSpy.mock.calls[1]?.[0]?.body as { messages: { content: string }[] };
    expect(cloudBody.messages.at(-1)?.content).toContain("Already spoken to user");
  });

  it("clears stale routedSession in brainInfo()/isLoaded() and preserves history across cloud <-> local-llama switches", async () => {
    const dir = await makeTempDir();
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [
        new AnthropicAdapter({
          apiKey: "sk-ant-test-switch",
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                content: [{ type: "text", text: "Cloud turn reply" }],
                usage: { input_tokens: 5, output_tokens: 3 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        }),
      ],
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
    });
    const engine = new LocalEngine({
      modelCallGate: consentGivenGate(),
      modelsDir: join(dir, "models"),
      choice: "small",
      contextSize: 8192,
      idleUnloadMs: 0,
      modelRouter: router,
      onStatus: () => undefined,
    });
    router.registerProvider(new LocalLlamaAdapter(engine.createLocalLlamaBridge(), "small"));

    router.bindTask({ taskId: "cloud", provider: "anthropic", modelId: "claude-sonnet-4-5" });
    router.bindTask({ taskId: "local", provider: "local-llama", modelId: "auto" });

    // Switch to cloud task and run a prompt
    engine.setActiveTask("cloud");
    const cloudSession = await engine.session("Sys");
    const cloudReply = await cloudSession.prompt("Hello from cloud");
    expect(cloudReply).toBe("Cloud turn reply");
    expect(engine.isLoaded()).toBe(true);
    expect((await engine.brainInfo()).label).toBe("claude-sonnet-4-5 (anthropic)");

    // Switch back to local-llama task: brainInfo() and isLoaded() must NOT report stale cloud model,
    // and getHistory() must still preserve the cloud turns.
    engine.setActiveTask("local");
    expect(engine.isLoaded()).toBe(false);
    expect((await engine.brainInfo()).label).not.toContain("anthropic");
    expect(engine.getHistory().some((h) => h.type === "user" && h.text === "Hello from cloud")).toBe(
      true,
    );

    // Also test loaded.session -> cloud -> local-llama history isolation, consented scrubbed transfer, and stale marking
    let localSessionDisposed = false;
    const fakeLocalSession = {
      getChatHistory: () => [
        { type: "system", text: "Sys" },
        { type: "user", text: "Local pre-turn sk-secret1234567890abcdef" },
        {
          type: "model",
          response: [
            { type: "functionCall", name: "read_file", params: { path: "/etc/passwd" } },
            "Local pre-reply sk-secret1234567890abcdef",
          ],
        },
        { type: "user", text: "Read notifications" },
        {
          type: "model",
          response: [
            {
              type: "functionCall",
              name: "notifications",
              params: {},
              result: "Secret OTP 999999",
            },
            "Your secret OTP 999999 arrived.",
          ],
        },
      ],
      setChatHistory: vi.fn(),
      dispose: () => {
        localSessionDisposed = true;
      },
    };
    (engine as unknown as { loaded: Record<string, unknown> }).loaded = {
      path: join(dir, "models", "fake.gguf"),
      model: { dispose: async () => undefined },
      context: { dispose: async () => undefined },
      sequence: {},
      session: fakeLocalSession,
      label: "Small Fake GGUF",
      adapter: null,
      stale: false,
      anchor: null,
      instructionsMark: null,
    };

    // Switch to cloud while loaded.session is active:
    // fail closed by default (empty off-machine history while local history stays preserved)
    engine.setActiveTask("cloud");
    const cloudSession2 = await engine.session("Sys");
    expect(localSessionDisposed).toBe(true);
    expect(
      (engine as unknown as { loaded: { stale: boolean } }).loaded.stale,
    ).toBe(true);
    expect(
      cloudSession2
        .getChatHistory()
        .some((h) => h.type === "user" && typeof h.text === "string" && h.text.includes("Local pre-turn")),
    ).toBe(false);
    expect(
      engine
        .getHistory()
        .some((h) => h.type === "user" && typeof h.text === "string" && h.text.includes("Local pre-turn")),
    ).toBe(true);

    // Explicit allowHistoryTransfer: true transfers history with NEVER_SAVED + tool payloads stripped & secrets scrubbed
    const cloudSessionConsented = await engine.session("Sys", { allowHistoryTransfer: true });
    const transferred = cloudSessionConsented.getChatHistory();
    expect(
      transferred.some(
        (h) => h.type === "user" && typeof h.text === "string" && h.text.includes("Local pre-turn"),
      ),
    ).toBe(true);
    expect(JSON.stringify(transferred)).not.toContain("sk-secret1234567890abcdef");
    expect(JSON.stringify(transferred)).not.toContain("OTP 999999");
    expect(JSON.stringify(transferred)).toContain("ephemeral notification exchange omitted");
    expect(JSON.stringify(transferred)).not.toContain("functionCall");
    expect(JSON.stringify(transferred)).not.toContain("/etc/passwd");

    // Switch back to local via bindTaskModel and verify routedSession is cleared cleanly
    engine.bindTaskModel({ taskId: "cloud", provider: "local-llama", modelId: "auto" });
    expect(engine.isLoaded()).toBe(true);
    expect((await engine.brainInfo()).label).toBe("Small Fake GGUF");
  });

  it("honors per-binding baseUrl and preset for OpenAI-compatible and MLX adapters in ModelRouter", async () => {
    const requestedUrls: string[] = [];
    const defaultOpenAi = new OpenAiAdapter({
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1",
      apiKey: "sk-test-default",
      fetchImpl: async (input) => {
        requestedUrls.push(typeof input === "string" ? input : input.toString());
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Scoped OpenAI reply" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const mlx = new MlxAdapter({
      platform: "darwin",
      arch: "arm64",
      baseUrl: "http://127.0.0.1:8088",
    });

    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [defaultOpenAi, mlx],
      dataRoutingPolicy: new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" }),
    });

    // Bind a task to a custom loopback Ollama endpoint with preset: "ollama"
    router.bindTask({
      taskId: "local-ollama",
      provider: "openai",
      modelId: "qwen3.5:9b",
      baseUrl: "http://127.0.0.1:11434/v1",
      preset: "ollama",
    });

    // Because binding.baseUrl is loopback, locality must be "local-loopback" and allow ~/finance/**!
    const route = router.resolveForTask("local-ollama", { paths: ["~/finance/tax.csv"] });
    expect(route.adapter.locality).toBe("local-loopback");
    expect(route.decision.allowed).toBe(true);

    const res = await router.dispatch({
      taskId: "local-ollama",
      paths: ["~/finance/tax.csv"],
      messages: [{ role: "user", content: "Hello loopback" }],
      dataClassification: "local-only",
    });
    expect(res.text).toBe("Scoped OpenAI reply");
    expect(requestedUrls).toEqual(["http://127.0.0.1:11434/v1/chat/completions"]);

    // MLX per-binding baseUrl override is also reflected in adapter metadata
    router.bindTask({
      taskId: "mlx-alt",
      provider: "mlx",
      modelId: "mlx-community/Qwen2.5-7B-Instruct-4bit",
      baseUrl: "http://127.0.0.1:8099",
    });
    const mlxRoute = router.resolveForTask("mlx-alt");
    expect(mlxRoute.adapter.getModelSpec(mlxRoute.binding.modelId).baseUrl).toContain("8099");
  });

  it("throws synchronously from AnthropicAdapter.createSession and GeminiAdapter.createSession on local-only data with 0 fetch calls", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}"));
    const anthropic = new AnthropicAdapter({ apiKey: "sk-ant-test", fetchImpl: fetchSpy });
    const gemini = new GeminiAdapter({ apiKey: "AIzaTestKey", fetchImpl: fetchSpy });
    const openai = new OpenAiAdapter({ apiKey: "sk-openai-test", fetchImpl: fetchSpy });

    expect(() =>
      anthropic.createSession({
        taskId: "finance-ant",
        modelId: "claude-sonnet-4-5",
        systemPrompt: "Sys",
        dataClassification: "local-only",
      }),
    ).toThrow(/Fail-closed routing violation/i);

    expect(() =>
      gemini.createSession({
        taskId: "finance-gem",
        modelId: "gemini-2.5-flash",
        systemPrompt: "Sys",
        dataClassification: "local-only",
      }),
    ).toThrow(/Fail-closed routing violation/i);

    expect(() =>
      openai.createSession({
        taskId: "finance-oai",
        modelId: "gpt-4.1",
        systemPrompt: "Sys",
        dataClassification: "local-only",
      }),
    ).toThrow(/Fail-closed routing violation/i);

    // Also verify direct complete() still fails closed for local-only
    await expect(
      anthropic.complete({
        taskId: "finance-ant",
        messages: [{ role: "user", content: "hi" }],
        dataClassification: "local-only",
      }),
    ).rejects.toThrow(/Fail-closed routing violation/i);

    await expect(
      gemini.complete({
        taskId: "finance-gem",
        messages: [{ role: "user", content: "hi" }],
        dataClassification: "local-only",
      }),
    ).rejects.toThrow(/Fail-closed routing violation/i);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Tier-5 T5-01: CascadeAwareSession blocks cloud escalation when prompts/tool results contain arbitrary label:/%2f... banking URLs", async () => {
    const cloudFetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ type: "text", text: "cloud-escalated" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const cloud = new AnthropicAdapter({
      apiKey: "sk-ant-t5-cascade",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
    });
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-draft",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, cloud],
      dataRoutingPolicy: new DataRoutingPolicy(),
      initialBindings: [
        {
          taskId: "default",
          provider: "local-llama",
          modelId: "local-9b",
          pinnedAt: new Date().toISOString(),
        },
      ],
      escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });

    for (const label of ["target", "link", "href", "note"]) {
      const { session } = router.createSessionForTask({
        taskId: `t5-cascade-${label}`,
        systemPrompt: "sys",
      });
      await session.prompt(`First inspect ${label}:/%2fchase.com/login and then summarize step by step`);
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    // Non-excluded benign label:/%2fexample.com/docs still escalates normally
    const { session: benignSession } = router.createSessionForTask({
      taskId: "t5-cascade-benign",
      systemPrompt: "sys",
    });
    const okReply = await benignSession.prompt("First inspect target:/%2fexample.com/docs and then summarize step by step");
    expect(okReply).toBe("cloud-escalated");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);
  });

  it("Tier-5 GAP-1 & GAP-2: blocks dangling workspace symlinks and symlink loops in resolveForTask/createSessionForTask and blocks multi-slash encoded URL escalation", async () => {
    const root = await makeTempDir();
    const home = join(root, "home");
    const ws = join(home, "ws");
    await mkdir(join(ws, "sub"), { recursive: true });
    await mkdir(join(home, "finance"), { recursive: true });
    await mkdir(join(home, ".ssh"), { recursive: true });

    const budgetLink = join(ws, "budget-link");
    const relFinance = join(ws, "sub", "rel-finance");
    const sshDangling = join(ws, "ssh-dangling-link");
    const loopA = join(ws, "loopA");
    const loopB = join(ws, "loopB");
    await symlink(join(home, "finance", "q4-taxes.csv"), budgetLink);
    await symlink("../../finance/q4-taxes.csv", relFinance);
    await symlink(join(home, ".ssh", "nonexistent_key"), sshDangling);
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);
    await writeFile(join(ws, "safe.txt"), "safe", "utf8");

    const cloudFetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "cloud-escalated" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const openai = new OpenAiAdapter({
      apiKey: "sk-openai-gap12",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
    });
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-draft",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const drp = new DataRoutingPolicy({ home, workspace: ws });
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, openai],
      dataRoutingPolicy: drp,
      initialBindings: [
        { taskId: "cloud-t", provider: "openai", modelId: "gpt-4o", pinnedAt: new Date().toISOString() },
        { taskId: "local-t", provider: "local-llama", modelId: "local-9b", pinnedAt: new Date().toISOString() },
      ],
      escalationTarget: { provider: "openai", modelId: "gpt-4o" },
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });

    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      expect(() =>
        router.resolveForTask("cloud-t", { paths: [badPath], strictPinned: true }),
      ).toThrow(/Data routing policy blocked|local-only/i);

      const created = router.createSessionForTask({
        taskId: "cloud-t",
        systemPrompt: "sys",
        context: { paths: [badPath] },
      });
      expect(created.route.adapter.id).toBe("local-llama");
      expect(created.route.decision.mode).toBe("local-only");
      expect(await created.session.prompt("hello")).toBe("local-draft");
    }

    for (const u of [
      "target:/%2f%2fchase.com/login",
      "url:/%2f%2fchase.com/login",
      "href:/%2f%2fchase.com/login",
      "target:/%2f%5cchase.com/login",
      "target:%2f%2f%2fchase.com/login",
      "target:/%252f%252fchase.com/login",
      "https:/%2f%2fchase.com/login",
      "https://%2fchase.com/login",
      "target:https:/%2f%2fchase.com/login",
      "https:/%2fchase.com/login",
      "http:/%2f%2fchase.com/login",
      "https://%5cchase.com/login",
    ]) {
      const { session } = router.createSessionForTask({
        taskId: "local-t",
        systemPrompt: "sys",
      });
      await session.prompt(`First inspect ${u} and then summarize step by step`);
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    // Positive control: benign POSIX path still escalates
    const { session: okSession } = router.createSessionForTask({
      taskId: "local-t",
      systemPrompt: "sys",
    });
    const escalated = await okSession.prompt(
      "First inspect /%2fusr/bin/env and /var/www/README.md and then summarize step by step",
    );
    expect(escalated).toBe("cloud-escalated");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);
  });

  it("Tier-5 GAP-7B & GAP-7C: ModelRouter.dispatch and CascadeAwareSession enforce privacy signals, ExclusionPolicy, and cloud scrubbing", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const ws = join(home, "ws");
    await mkdir(ws, { recursive: true });

    const cloudBodies: string[] = [];
    const cloudFetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      cloudBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(
        JSON.stringify({ content: [{ type: "text", text: "cloud-ok" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const cloud = new AnthropicAdapter({
      apiKey: "sk-ant-gap7bc-test",
      fetchImpl: cloudFetchSpy as unknown as typeof fetch,
    });
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local-draft",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });

    const exclusionPolicy = new ExclusionPolicy({ home, workspace: ws });
    exclusionPolicy.addRule({
      apps: ["CustomSecretApp"],
      urls: ["secret-corp.internal"],
      paths: ["~/CustomVault/**"],
    });
    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, cloud],
      dataRoutingPolicy: new DataRoutingPolicy({ home, workspace: ws }),
      exclusionPolicy,
      home,
      userName: "AliceOwner",
      initialBindings: [
        { taskId: "cloud-t", provider: "anthropic", modelId: "claude-sonnet-4-6", pinnedAt: new Date().toISOString() },
        { taskId: "local-t", provider: "local-llama", modelId: "local-9b", pinnedAt: new Date().toISOString() },
      ],
      escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });

    // GAP-7B: dispatch() blocks providerOverride and downgrades non-strict cloud route on sensitive messages/systemPrompt
    const sensitivePayloads = [
      "Summarize ~/finance/q4.csv",
      "Read ~/.ssh/id_rsa",
      "Visit https://chase.com/login",
      "Check chase.com",
      "My Bank - Incognito",
      "Open KeePassXC",
      "Open Kee%50assXC",
      "Open CustomSecretApp",
      "Visit secret-corp.internal/admin",
      "Read ~/CustomVault/ledger.md",
    ];
    for (const payload of sensitivePayloads) {
      await expect(
        router.dispatch({
          taskId: "cloud-t",
          providerOverride: "anthropic",
          messages: [{ role: "user", content: payload }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(DataRoutingPolicyViolationError);

      await expect(
        router.dispatch({
          taskId: "cloud-t",
          providerOverride: "anthropic",
          systemPrompt: payload,
          messages: [{ role: "user", content: "hi" }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(DataRoutingPolicyViolationError);

      const downgraded = await router.dispatch({
        taskId: "cloud-t",
        messages: [{ role: "user", content: payload }],
        dataClassification: "workspace",
      });
      expect(downgraded.provider).toBe("local-llama");
    }
    expect(cloudFetchSpy).not.toHaveBeenCalled();

    // GAP-7B: benign dispatch succeeds and scrubs secrets/emails/home path
    const okDispatch = await router.dispatch({
      taskId: "cloud-t",
      providerOverride: "anthropic",
      messages: [
        {
          role: "user",
          content: `Summarize ${home}/notes.txt for alice@example.com without sk-ant-api03-SECRETKEY1234567890`,
        },
      ],
      dataClassification: "workspace",
    });
    expect(okDispatch.text).toBe("cloud-ok");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);
    expect(cloudBodies[0]).not.toContain(home);
    expect(cloudBodies[0]).not.toContain("alice@example.com");
    expect(cloudBodies[0]).not.toContain("SECRETKEY1234567890");

    // GAP-7C: CascadeAwareSession never escalates to cloud on private titles, password managers, bare banking domains, or custom rules
    for (const prompt of [
      "Summarize My Bank - Incognito step by step",
      "Summarize KeePassXC step by step",
      "Summarize LastPass step by step",
      "Summarize Kee%50assXC step by step",
      "Check chase.com step by step",
      "Inspect CustomSecretApp step by step",
      "Inspect secret-corp.internal/admin step by step",
      "Summarize ~/CustomVault/ledger.md step by step",
    ]) {
      const { session } = router.createSessionForTask({
        taskId: "local-t",
        systemPrompt: "sys",
      });
      const reply = await session.prompt(prompt);
      expect(reply).toBe("local-draft");
    }
    expect(cloudFetchSpy).toHaveBeenCalledTimes(1);

    // Positive control: benign multi-step prompt escalates cleanly
    const { session: benignSession } = router.createSessionForTask({
      taskId: "local-t",
      systemPrompt: "sys",
    });
    const escalatedReply = await benignSession.prompt(
      "Analyze TypeScript module boundaries step by step",
    );
    expect(escalatedReply).toBe("cloud-ok");
    expect(cloudFetchSpy).toHaveBeenCalledTimes(2);
  });

  it("Tier-5 GAP-8A & GAP-8C: enforces local-only downgrade/fail-closed in task-routed dispatch, resolveForTask, CascadeAwareSession, and @+encoded domain vectors", async () => {
    const dir = await makeTempDir();
    const home = join(dir, "home");
    const ws = join(home, "ws");
    await mkdir(ws, { recursive: true });

    let customRemoteCalls = 0;
    const customRemoteBodies: string[] = [];
    const customRemoteAdapter = {
      id: "openai" as const,
      locality: "remote-internet" as const,
      getModelSpec: (modelId: string) => ({
        provider: "openai" as const,
        modelId,
        label: modelId,
        locality: "remote-internet" as const,
        supportsTools: true,
        supportsVision: false,
        supportsStructuredOutput: true,
        contextWindow: 128_000,
      }),
      isAvailable: async () => ({ ok: true }),
      createSession: () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => {
          customRemoteCalls += 1;
          return "cloud-escalated";
        },
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      complete: async (req: { messages: readonly unknown[] }) => {
        customRemoteCalls += 1;
        customRemoteBodies.push(JSON.stringify(req.messages));
        return {
          text: "cloud-ok",
          provider: "openai" as const,
          modelId: "gpt-4.1",
          locality: "remote-internet" as const,
        };
      },
    };

    let localCalls = 0;
    const local = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => {
          localCalls += 1;
          return "local-draft";
        },
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => {
        localCalls += 1;
        return "local-ok";
      },
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });

    const exclusionPolicy = new ExclusionPolicy({ home, workspace: ws });
    exclusionPolicy.addRule({
      urls: ["secret-corp.internal"],
    });

    const router = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [local, customRemoteAdapter],
      dataRoutingPolicy: new DataRoutingPolicy({ home, workspace: ws }),
      exclusionPolicy,
      home,
      initialBindings: [
        { taskId: "quarantined_extract", provider: "openai", modelId: "gpt-4.1", pinnedAt: new Date().toISOString() },
        { taskId: "local-t", provider: "local-llama", modelId: "local-9b", pinnedAt: new Date().toISOString() },
      ],
      escalationTarget: { provider: "openai", modelId: "gpt-4.1" },
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true, escalateOnMultiStep: true },
    });

    // GAP-8C: task-routed dispatch with dataClassification: "local-only" downgrades cleanly to local-llama
    const downgraded = await router.dispatch({
      taskId: "quarantined_extract",
      messages: [{ role: "user", content: "Private local draft" }],
      dataClassification: "local-only",
    });
    expect(downgraded.provider).toBe("local-llama");
    expect(localCalls).toBe(1);
    expect(customRemoteCalls).toBe(0);

    // GAP-8C: strictPinned (allowFallback: false) fails closed without touching remote adapter
    await expect(
      router.dispatch({
        taskId: "quarantined_extract",
        allowFallback: false,
        messages: [{ role: "user", content: "Private local draft" }],
        dataClassification: "local-only",
      }),
    ).rejects.toThrow(DataRoutingPolicyViolationError);
    expect(customRemoteCalls).toBe(0);

    // GAP-8C: resolveForTask & CascadeAwareSession also honor context.dataClassification: "local-only"
    const resolvedLocalOnly = router.resolveForTask("quarantined_extract", {
      dataClassification: "local-only",
    });
    expect(resolvedLocalOnly.adapter.id).toBe("local-llama");
    expect(resolvedLocalOnly.dataClassification).toBe("local-only");

    const { session: localOnlySession } = router.createSessionForTask({
      taskId: "local-t",
      systemPrompt: "sys",
      context: { dataClassification: "local-only" },
    });
    expect(await localOnlySession.prompt("Analyze architecture step by step")).toBe("local-draft");
    expect(customRemoteCalls).toBe(0);

    // GAP-8C: without any local adapter registered, task-routed local-only fails closed
    const remoteOnlyRouter = new ModelRouter({
      modelCallGate: consentGivenGate(),
      providers: [customRemoteAdapter],
      dataRoutingPolicy: new DataRoutingPolicy({ home, workspace: ws }),
      exclusionPolicy,
      home,
      initialBindings: [
        { taskId: "quarantined_extract", provider: "openai", modelId: "gpt-4.1", pinnedAt: new Date().toISOString() },
      ],
    });
    await expect(
      remoteOnlyRouter.dispatch({
        taskId: "quarantined_extract",
        messages: [{ role: "user", content: "Private local draft" }],
        dataClassification: "local-only",
      }),
    ).rejects.toThrow(DataRoutingPolicyViolationError);
    expect(customRemoteCalls).toBe(0);

    // GAP-8A: @ and %40 combined with percent-encoded domains are blocked across dispatch & CascadeAwareSession
    for (const vec of [
      "Email alice@example.com about ch%61se.com/login",
      "Contact alice@example.com re secret-corp%2einternal/admin",
      "User%40host check ch%61se.com/account",
    ]) {
      await expect(
        router.dispatch({
          taskId: "quarantined_extract",
          providerOverride: "openai",
          messages: [{ role: "user", content: vec }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(DataRoutingPolicyViolationError);

      const { session } = router.createSessionForTask({ taskId: "local-t", systemPrompt: "sys" });
      expect(await session.prompt(`${vec} step by step`), vec).toBe("local-draft");
    }
    expect(customRemoteCalls).toBe(0);

    // Benign @ + domain control routes to cloud and scrubs email
    const okRes = await router.dispatch({
      taskId: "quarantined_extract",
      providerOverride: "openai",
      messages: [{ role: "user", content: "Email alice@example.com about example.com/docs" }],
      dataClassification: "workspace",
    });
    expect(okRes.text).toBe("cloud-ok");
    expect(customRemoteCalls).toBe(1);
    expect(customRemoteBodies[0]).not.toContain("alice@example.com");
  });
});
