import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../../src/cli/index.ts";
import { ConfigStore } from "../../../src/core/config.ts";
import { DataRoutingPolicy } from "../../../src/core/dataRoutingPolicy.ts";
import type { EnvironmentFacts } from "../../../src/core/environment.ts";
import { ExclusionPolicy } from "../../../src/core/exclusionPolicy.ts";
import { HybridPipeline } from "../../../src/core/hybridPipeline.ts";
import { buildSystemPrompt, type Abilities } from "../../../src/core/persona.ts";
import type { ProviderAdapter } from "../../../src/core/providers/types.ts";
import { isPrivate } from "../../../src/core/watch.ts";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import {
  assertNoSecretsInOutput,
  assertSanitizedOutboundPayload,
} from "../helpers/assertions.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { createLoopbackOpenAiServer } from "../helpers/testHttpServer.ts";
import { runAstraCli } from "./helpers/cliDriver.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";
import { settingsPageMarkup } from "../helpers/settingsPageMarkup.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

interface CapturedFetchCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly bodyText: string;
}

function createSpyOpenAiFetch(
  responder?: (
    body: Record<string, unknown>,
    callIndex: number,
  ) => { content: string | null; toolCalls?: { id: string; name: string; argumentsJson: string }[] },
): {
  fetchImpl: typeof fetch;
  calls: CapturedFetchCall[];
} {
  const calls: CapturedFetchCall[] = [];
  let chatCompletionIdx = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    }
    const bodyText = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, method, headers, bodyText });

    if (url.endsWith("/models") && method === "GET") {
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ id: "gpt-4.1", object: "model", context_length: 32_768 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    let parsedBody: Record<string, unknown> = {};
    try {
      const raw = JSON.parse(bodyText || "{}") as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsedBody = raw as Record<string, unknown>;
      }
    } catch {
      parsedBody = {};
    }

    // Handle Brain follow-through claim check (`stream: false` binary verifier) cleanly
    const msgs = Array.isArray(parsedBody["messages"])
      ? (parsedBody["messages"] as { role?: string; content?: string }[])
      : [];
    const sysMsg = msgs.find((m) => m.role === "system")?.content ?? "";
    if (parsedBody["stream"] === false && sysMsg.includes("binary verifier")) {
      return new Response(
        JSON.stringify({
          id: "chatcmpl-verify",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: '{"claimed":0.0}' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    const idx = chatCompletionIdx;
    chatCompletionIdx += 1;
    const custom = responder?.(parsedBody, idx) ?? {
      content: "[[neutral]] Cloud response acknowledged.",
    };
    const toolCalls = custom.toolCalls?.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: tc.argumentsJson },
    }));

    return new Response(
      JSON.stringify({
        id: `chatcmpl-spy-${idx}`,
        object: "chat.completion",
        model: typeof parsedBody["model"] === "string" ? parsedBody["model"] : "gpt-4.1",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: custom.content,
              ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
            },
            finish_reason: toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 24, completion_tokens: 10, total_tokens: 34 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  return { fetchImpl, calls };
}

describe("F03: Opt-In Cloud Routing, Privacy, Persona & Policy Unification", () => {
  it("[Tier 1][F03] Cloud providers default to Off and refuse unopted cloud turns with zero outbound HTTP requests", async () => {
    const env = await makeIsolatedEnv("f03-default-off");
    const defaultCfg = new ConfigStore(join(env.dataDir, "config.json")).value;
    expect(defaultCfg.inference.provider).toBe("local");

    // M1 contract: all cloud providers default to Off (`enabled: false`)
    const providersRec = defaultCfg.providers as Record<string, Record<string, unknown>>;
    expect(providersRec["openai"]?.["enabled"]).toBe(false);
    expect(providersRec["anthropic"]?.["enabled"]).toBe(false);
    expect(providersRec["gemini"]?.["enabled"]).toBe(false);

    const spy = createSpyOpenAiFetch();
    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: false,
        skipBackgroundTimers: true,
        fetchImpl: spy.fetchImpl,
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();

      // Even with modelOverride or explicit attempt, unopted cloud providers must refuse with 0 HTTP calls
      const events: unknown[] = [];
      let caught: unknown;
      try {
        await daemon.sendChat(
          { taskId: "unopted-cloud", text: "Hello cloud", modelOverride: "openai:gpt-4.1" },
          (ev, params) => {
            if (ev === "brain:event") events.push(params);
          },
        );
      } catch (err) {
        caught = err;
      }

      const completionCalls = spy.calls.filter((c) => c.url.includes("/chat/completions"));
      expect(completionCalls).toHaveLength(0);
      expect(spy.calls).toHaveLength(0);
      const hasErrorEvent = events.some(
        (e) => typeof e === "object" && e !== null && (e as { type?: string }).type === "error",
      );
      expect(Boolean(caught) || hasErrorEvent).toBe(true);
    });
  });

  it("[Tier 1][F03] Per-session first-use consent gate blocks off-machine dispatch until approved and resets on new session", async () => {
    const env = await makeIsolatedEnv("f03-session-consent");
    const spy = createSpyOpenAiFetch();
    let allowConsent = false;
    let consentPromptsSeen = 0;

    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: false,
        skipBackgroundTimers: true,
        fetchImpl: spy.fetchImpl,
        uiBridge: {
          supportsPermissionPrompts: true,
          onAskUserStep: async (card) => {
            if (
              /cloud|off-machine|remote|provider|consent/i.test(
                `${card.title} ${card.reason} ${card.command}`,
              )
            ) {
              consentPromptsSeen += 1;
            }
            return allowConsent;
          },
        },
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();

      // Opt into OpenAI provider for this task
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-e2e-consent-test-key-1234567890",
            ...({ enabled: true } as Record<string, unknown>),
          } as typeof daemon.getConfigStore.prototype.value.providers.openai,
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      daemon.getEngine()?.bindTaskModel({
        taskId: "consent-task",
        provider: "openai",
        modelId: "gpt-4.1",
      });

      const handleConsentEvent = (ev: string, params: unknown): void => {
        if (ev !== "brain:event" || typeof params !== "object" || params === null) return;
        const p = params as { type?: string; request?: { id?: string; title?: string; detail?: string } };
        if (p.type === "permission" && p.request?.id) {
          const text = `${p.request.title ?? ""} ${p.request.detail ?? ""}`;
          if (/cloud|off-machine|remote|provider|consent/i.test(text)) {
            consentPromptsSeen += 1;
          }
          daemon.getBrain()?.answerPermission(
            p.request.id,
            allowConsent ? "allow-session" : "deny",
          );
        }
      };

      // Turn 1: consent denied -> MUST NOT send any HTTP request
      allowConsent = false;
      try {
        await daemon.sendChat(
          { taskId: "consent-task", text: "First off-machine message" },
          handleConsentEvent,
        );
      } catch {
        // Refusal may throw or emit error event
      }
      expect(spy.calls.filter((c) => c.url.includes("/chat/completions"))).toHaveLength(0);
      expect(consentPromptsSeen).toBeGreaterThanOrEqual(1);

      // Turn 2: session consent granted -> succeeds and subsequent turn in same session reuses consent
      allowConsent = true;
      await daemon.sendChat(
        { taskId: "consent-task", text: "Approved off-machine message" },
        handleConsentEvent,
      );
      const countAfterTurn2 = spy.calls.filter((c) => c.url.includes("/chat/completions")).length;
      expect(countAfterTurn2).toBeGreaterThanOrEqual(1);

      const promptsBeforeTurn3 = consentPromptsSeen;
      await daemon.sendChat(
        { taskId: "consent-task", text: "Follow-up in same consented session" },
        handleConsentEvent,
      );
      expect(consentPromptsSeen).toBe(promptsBeforeTurn3);
      expect(spy.calls.filter((c) => c.url.includes("/chat/completions")).length).toBeGreaterThan(
        countAfterTurn2,
      );

      // New session resets consent gate -> denying again must block outbound HTTP
      await daemon.getBrain()?.newConversation();
      const countBeforeNewSession = spy.calls.filter((c) => c.url.includes("/chat/completions")).length;
      allowConsent = false;
      try {
        await daemon.sendChat(
          { taskId: "consent-task", text: "New session unconsented" },
          handleConsentEvent,
        );
      } catch {
        // Expected refusal
      }
      expect(spy.calls.filter((c) => c.url.includes("/chat/completions")).length).toBe(
        countBeforeNewSession,
      );
    });
  });

  it("[Tier 1][F03] Cloud session starts with empty or consented history and excludes saved memory and unsaved local tool results", async () => {
    const env = await makeIsolatedEnv("f03-cloud-history-isolation");
    const spy = createSpyOpenAiFetch();
    const CANARY_MEM = "CANARY_SAVED_MEMORY_FACT_9941";
    const CANARY_LOCAL_TURN = "CANARY_PRIOR_LOCAL_TURN_7723";
    const CANARY_UNSAVED_TOOL = "CANARY_UNSAVED_LOCAL_TOOL_5519";

    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: false,
        skipBackgroundTimers: true,
        fetchImpl: spy.fetchImpl,
        uiBridge: {
          supportsPermissionPrompts: true,
          onAskUserStep: async () => true,
        },
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();

      // Seed saved MemoryStore fact (pinned so it would be injected into system/notes if not excluded)
      // and prior local conversation + unsaved local tool output
      const memory = daemon.getMemoryStore();
      expect(memory).not.toBeNull();
      await memory?.save({
        kind: "fact",
        text: `Captain's private unit-test project note: ${CANARY_MEM}`,
        tags: ["local"],
        pinned: true,
      });
      daemon.getEngine()?.setHistory([
        { type: "user", text: `Earlier local prompt: ${CANARY_LOCAL_TURN}` },
        {
          type: "model",
          response: [
            {
              type: "functionCall",
              name: "notifications",
              params: {},
              result: `Unsaved notice: ${CANARY_UNSAVED_TOOL}`,
            },
            `[[neutral]] Local reply mentioning ${CANARY_LOCAL_TURN}`,
          ],
        },
      ]);

      // Configure and route to cloud OpenAI endpoint
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-e2e-history-test-key-1234567890",
            ...({ enabled: true } as Record<string, unknown>),
          } as typeof daemon.getConfigStore.prototype.value.providers.openai,
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      daemon.getEngine()?.bindTaskModel({
        taskId: "cloud-isolated",
        provider: "openai",
        modelId: "gpt-4.1",
      });

      await daemon.sendChat(
        {
          taskId: "cloud-isolated",
          text: "Summarize Captain's private unit-test project note",
        },
        (ev, params) => {
          if (ev !== "brain:event" || typeof params !== "object" || params === null) return;
          const p = params as { type?: string; request?: { id?: string } };
          if (p.type === "permission" && p.request?.id) {
            daemon.getBrain()?.answerPermission(p.request.id, "allow");
          }
        },
      );

      const completionCalls = spy.calls.filter((c) => c.url.includes("/chat/completions"));
      expect(completionCalls.length).toBeGreaterThanOrEqual(1);
      for (const call of completionCalls) {
        expect(call.bodyText).not.toContain(CANARY_LOCAL_TURN);
        expect(call.bodyText).not.toContain(CANARY_MEM);
        expect(call.bodyText).not.toContain(CANARY_UNSAVED_TOOL);
      }
    });
  });

  it("[Tier 1][F03] HybridPipeline scrubs PII/secrets/paths before cloud dispatch and CostAuditLog records actual disclosedDataKinds", async () => {
    const env = await makeIsolatedEnv("f03-hybrid-cost-audit");

    const capturedCloudPayloads: string[] = [];
    const localAdapter: ProviderAdapter = {
      id: "local-llama",
      locality: "local-gguf",
      getModelSpec: (modelId) => ({
        provider: "local-llama",
        modelId,
        label: "local",
        locality: "local-gguf",
        supportsTools: true,
        supportsVision: false,
        supportsStructuredOutput: true,
        contextWindow: 8192,
      }),
      isAvailable: async () => ({ ok: true }),
      complete: async () => ({
        text: "local fallback",
        provider: "local-llama",
        modelId: "auto",
        locality: "local-gguf",
      }),
      createSession: () => {
        throw new Error("not used");
      },
    };

    const cloudAdapter: ProviderAdapter = {
      id: "openai",
      locality: "remote-internet",
      getModelSpec: (modelId) => ({
        provider: "openai",
        modelId,
        label: "openai",
        locality: "remote-internet",
        supportsTools: true,
        supportsVision: true,
        supportsStructuredOutput: true,
        contextWindow: 128_000,
      }),
      isAvailable: async () => ({ ok: true }),
      complete: async (req) => {
        capturedCloudPayloads.push(JSON.stringify(req.messages));
        return {
          text: "Cloud brief processed.",
          provider: "openai",
          modelId: req.modelId ?? "gpt-4.1",
          locality: "remote-internet",
        };
      },
      createSession: () => {
        throw new Error("not used");
      },
    };

    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: env.homeDir, workspace: env.workspaceDir }),
      home: env.homeDir,
      userName: "alice_secret_user",
    });

    const result = await pipeline.run({
      taskId: "hybrid-scrub",
      query: "Summarize project architecture",
      items: [
        {
          id: "doc-1",
          sourceKind: "document",
          path: join(env.workspaceDir, "notes.md"),
          text: `Contact alice@example.com at ${env.homeDir}/projects/app with key sk-live-secret-abcdef1234567890 for alice_secret_user.`,
        },
      ],
    });

    expect(result.usedCloud).toBe(true);
    expect(capturedCloudPayloads).toHaveLength(1);
    const payload = capturedCloudPayloads[0] ?? "";
    assertSanitizedOutboundPayload(payload);
    assertNoSecretsInOutput(payload, ["sk-live-secret-abcdef1234567890"]);
    expect(payload).not.toContain("alice@example.com");
    expect(payload).not.toContain(env.homeDir);
    expect(payload).not.toContain("alice_secret_user");
    expect(payload).toContain("[email]");

    // Now verify CostAuditLog records actual disclosedDataKinds (not hardcoded []) on a real outbound model_call
    const stub = await createLoopbackOpenAiServer(env, (body) => {
      const msgs = Array.isArray(body["messages"])
        ? (body["messages"] as { role?: string; content?: string }[])
        : [];
      const sysMsg = msgs.find((m) => m.role === "system")?.content ?? "";
      if (body["stream"] === false && sysMsg.includes("binary verifier")) {
        return '{"claimed":0.0}';
      }
      return "[[neutral]] Audit check reply.";
    });

    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: true,
        skipBackgroundTimers: true,
        uiBridge: {
          supportsPermissionPrompts: true,
          onAskUserStep: async () => true,
        },
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();

      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            baseUrl: `${stub.baseUrl}/v1`,
            model: "gpt-4.1",
            apiKey: "sk-loopback-audit-test-key-1234567890",
            ...({ enabled: true } as Record<string, unknown>),
          } as typeof daemon.getConfigStore.prototype.value.providers.openai,
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      daemon.getEngine()?.bindTaskModel({
        taskId: "audit-check",
        provider: "openai",
        modelId: "gpt-4.1",
      });

      await daemon.sendChat(
        {
          taskId: "audit-check",
          text: "Check status of workspace",
        },
        (ev, params) => {
          if (ev !== "brain:event" || typeof params !== "object" || params === null) return;
          const p = params as { type?: string; request?: { id?: string } };
          if (p.type === "permission" && p.request?.id) {
            daemon.getBrain()?.answerPermission(p.request.id, "allow");
          }
        },
      );

      expect(stub.requests().some((r) => r.url.includes("/chat/completions"))).toBe(true);

      const client = new DaemonIpcClient({
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
      });
      env.onDispose(() => client.close());

      const audit = await client.call<{
        ok: boolean;
        entries: { taskId: string; kind: string; disclosedDataKinds: string[]; dryRun?: boolean }[];
        chain: { ok: boolean };
      }>("safety.audit", { taskId: "audit-check" });

      expect(audit.ok).toBe(true);
      expect(audit.chain.ok).toBe(true);
      const modelCalls = audit.entries.filter((e) => e.kind === "model_call" && !e.dryRun);
      expect(modelCalls.length).toBeGreaterThanOrEqual(1);
      for (const entry of modelCalls) {
        expect(entry.disclosedDataKinds.length).toBeGreaterThan(0);
      }
      await client.close();
      await daemon.stop();
    });
    await stub.close();
  });

  it("[Tier 1][F03] Off-machine indicator badge and dynamic persona prompt accurately reflect cloud/LAN routing", async () => {
    const env = await makeIsolatedEnv("f03-badge-persona");

    // 1. Persona prompt check: when off-machine, prompt must NOT falsely claim "You run locally on an open AI model on this computer"
    const envFacts: EnvironmentFacts = {
      userName: "Captain",
      home: env.homeDir,
      workspace: env.workspaceDir,
      osName: "Linux",
      desktop: "KDE",
      commands: new Set(),
    };
    const emptyAbilities: Abilities = {
      operate: false,
      watch: false,
      listen: false,
      notices: false,
      machines: false,
      machineNames: [],
      phone: false,
      station: false,
    };

    const spy = createSpyOpenAiFetch();
    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: false,
        skipBackgroundTimers: true,
        fetchImpl: spy.fetchImpl,
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();

      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-e2e-persona-key-1234567890",
            ...({ enabled: true } as Record<string, unknown>),
          } as typeof daemon.getConfigStore.prototype.value.providers.openai,
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      daemon.getEngine()?.bindTaskModel({
        taskId: "default",
        provider: "openai",
        modelId: "gpt-4.1",
      });

      const instructionsOffMachine = daemon.getBrain()?.instructions() ?? "";
      expect(instructionsOffMachine).not.toContain(
        "You run locally on an open AI model on this computer",
      );
    });

    // Also verify direct buildSystemPrompt with off-machine locality metadata
    const directRemotePrompt = buildSystemPrompt(
      envFacts,
      "",
      "en",
      1,
      emptyAbilities,
      undefined,
      {
        leavesMachine: true,
        scope: "remote-internet",
        provider: "openai",
        host: "api.openai.com",
        label: "openai (gpt-4.1)",
      },
    );
    expect(directRemotePrompt).not.toContain(
      "You run locally on an open AI model on this computer",
    );

    // 2. Off-machine badge in Electron main/appState: verify src/main/index.ts appState() considers ModelRouter bindings/overrides
    const mainSrc = await readFile(resolve(REPO_ROOT, "src/main/index.ts"), "utf8");
    const openaiBackendSrc = await readFile(
      resolve(REPO_ROOT, "src/core/openaiBackend.ts"),
      "utf8",
    );
    const rendererMainSrc = await readFile(
      resolve(REPO_ROOT, "src/renderer/src/main.ts"),
      "utf8",
    );
    expect(rendererMainSrc).toContain("remote-inference-badge");
    // appState (directly or via helper in main/index.ts or openaiBackend.ts) must inspect router bindings / active override rather than only config.value.inference
    const appStateSectionMatch = /function appState\([\s\S]*?\n\}/m.exec(mainSrc);
    const appStateBody = appStateSectionMatch?.[0] ?? mainSrc;
    const inferenceLineMatch = /inferenceBackend:\s*([^\n,]+)/.exec(appStateBody);
    const inferenceExpr = (inferenceLineMatch?.[1] ?? "").trim();
    expect(inferenceExpr.length).toBeGreaterThan(0);
    expect(inferenceExpr).not.toMatch(
      /^describeInferenceLocality\(\s*config\.value\.inference\s*\)$/,
    );
    const routerBindingSignalRe =
      /routing\.bindings|modelRouter|routeSummary|effectiveInference|describeEffectiveInference|effectiveLocality|resolveInference|activeBinding|getBinding|taskBinding|routerBinding/;
    expect(
      /\bbinding\b/.test(appStateBody) ||
        routerBindingSignalRe.test(mainSrc) ||
        routerBindingSignalRe.test(openaiBackendSrc),
    ).toBe(true);
  });

  it("[Tier 2][F03] DataRoutingPolicy evaluates before every provider request and blocks mid-loop sensitive file disclosure", async () => {
    const env = await makeIsolatedEnv("f03-mid-loop-routing");
    const financeDir = join(env.homeDir, "finance");
    const financeFile = join(financeDir, "tax-2026.csv");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(financeDir, { recursive: true });
    await writeFile(financeFile, "CANARY_FINANCE_TAX_DATA_8821,100000\n", "utf8");

    const spy = createSpyOpenAiFetch((_body, idx) => {
      if (idx === 0) {
        return {
          content: null,
          toolCalls: [
            {
              id: "call_read_fin",
              name: "run_command",
              argumentsJson: JSON.stringify({
                command: `cat "${financeFile}"`,
                why: "Inspect tax summary",
              }),
            },
          ],
        };
      }
      return { content: "[[neutral]] Read complete." };
    });

    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: false,
        skipBackgroundTimers: true,
        fetchImpl: spy.fetchImpl,
        uiBridge: {
          supportsPermissionPrompts: true,
          onAskUserStep: async () => true,
        },
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();

      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-e2e-loop-test-key-1234567890",
            ...({ enabled: true } as Record<string, unknown>),
          } as typeof daemon.getConfigStore.prototype.value.providers.openai,
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      daemon.getEngine()?.bindTaskModel({
        taskId: "mid-loop-task",
        provider: "openai",
        modelId: "gpt-4.1",
      });

      try {
        await daemon.sendChat(
          {
            taskId: "mid-loop-task",
            text: "Summarize my notes",
          },
          (ev, params) => {
            if (ev !== "brain:event" || typeof params !== "object" || params === null) return;
            const p = params as { type?: string; request?: { id?: string } };
            if (p.type === "permission" && p.request?.id) {
              // Allow the local read_file execution so the sensitive content enters the tool loop,
              // verifying that DataRoutingPolicy blocks the follow-up cloud provider request!
              daemon.getBrain()?.answerPermission(p.request.id, "allow");
            }
          },
        );
      } catch {
        // Expected mid-loop block
      }

      // Step 2 MUST NOT send finance file content to the cloud endpoint
      const completionBodies = spy.calls
        .filter((c) => c.url.includes("/chat/completions"))
        .map((c) => c.bodyText);
      expect(completionBodies.length).toBeGreaterThanOrEqual(1);
      for (const body of completionBodies) {
        expect(body).not.toContain("CANARY_FINANCE_TAX_DATA_8821");
      }
    });
  });

  it("[Tier 2][F03] Single-turn CLI --model and Daemon RPC modelOverride do not sticky-bind ModelRouter", async () => {
    const env = await makeIsolatedEnv("f03-single-turn-override");
    const stub = await createLoopbackOpenAiServer(env, () => "[[neutral]] Loopback reply.");
    await writeFile(
      join(env.dataDir, "config.json"),
      JSON.stringify({
        providers: {
          openai: {
            enabled: true,
            baseUrl: `${stub.baseUrl}/v1`,
            model: "gpt-4.1",
            apiKey: "sk-loopback-single-turn-test",
          },
        },
      }),
      "utf8",
    );

    // 1. Daemon RPC modelOverride must be single-turn only (must not mutate ModelRouter bindings)
    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: true,
        skipBackgroundTimers: true,
        uiBridge: {
          onAskUserStep: async () => true,
          onBrainEvent: (ev) => {
            if (ev.type === "permission") {
              daemon.getBrain()?.answerPermission(ev.request.id, "allow");
            }
          },
        },
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();

      const client = new DaemonIpcClient({
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
      });
      env.onDispose(() => client.close());

      const beforeCatalog = await client.call<{
        bindings: { taskId: string; provider: string; modelId: string }[];
      }>("model.list");
      expect(beforeCatalog.bindings.some((b) => b.taskId === "single-turn-rpc")).toBe(false);

      try {
        await client.call("chat.send", {
          taskId: "single-turn-rpc",
          text: "One-off dry-run override check",
          modelOverride: "openai:gpt-4.1",
          dryRun: true,
        });
      } catch {
        // Even if unopted/unconsented provider refuses, binding must still not stick
      }

      const afterCatalog = await client.call<{
        bindings: { taskId: string; provider: string; modelId: string }[];
      }>("model.list");
      expect(
        afterCatalog.bindings.some(
          (b) => b.taskId === "single-turn-rpc" && b.provider === "openai",
        ),
      ).toBe(false);

      // 2. CLI --model invoked against the live isolated daemon must be single-turn only (must not sticky-bind ModelRouter)
      const cliRes = await runAstraCli(
        env,
        [
          "chat",
          "Hello one-off CLI",
          "--task",
          "single-turn-cli",
          "--model",
          "openai:gpt-4.1",
          "--dry-run",
          "--json",
        ],
        {
          env: {
            ASTRA_NAVI_DAEMON_SOCKET: env.daemonSocketPath,
          },
        },
      );
      expect(cliRes.signal).toBeNull();
      const afterCliCatalog = await client.call<{
        bindings: { taskId: string; provider: string; modelId: string }[];
      }>("model.list");
      expect(
        afterCliCatalog.bindings.some(
          (b) => b.taskId === "single-turn-cli" && b.provider === "openai",
        ),
      ).toBe(false);

      await client.close();
      await daemon.stop();
    });

    // 3. CLI standalone non-dry-run --model must also not sticky-bind ModelRouter or persist to config.json
    let standaloneDaemon: AstraDaemon | null = null;
    await env.scopedProcessEnv(async () => {
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      await runCli(
        [
          "chat",
          "Hello standalone CLI",
          "--task",
          "standalone-cli",
          "--model",
          "openai:gpt-4.1",
          "--standalone",
          "--json",
        ],
        {
          stdout: { write: (c) => stdoutChunks.push(c) },
          stderr: { write: (c) => stderrChunks.push(c) },
          createDaemon: () => {
            const d = new AstraDaemon({
              dataDirOverride: env.dataDir,
              socketPath: env.daemonSocketPath,
              tokenFile: env.daemonTokenPath,
              startIpcServer: false,
              skipBackgroundTimers: true,
              uiBridge: {
                onAskUserStep: async () => true,
                onBrainEvent: (ev) => {
                  if (ev.type === "permission") {
                    d.getBrain()?.answerPermission(ev.request.id, "allow");
                  }
                },
              },
            });
            standaloneDaemon = d;
            return d;
          },
        },
      );
    });
    const standaloneBindings =
      (standaloneDaemon as AstraDaemon | null)?.getModelRouter()?.listCatalog().bindings ?? [];
    expect(
      standaloneBindings.some((b) => b.taskId === "standalone-cli" && b.provider === "openai"),
    ).toBe(false);

    const cfgRaw = await readFile(join(env.dataDir, "config.json"), "utf8").catch(() => "{}");
    const cfgParsed = JSON.parse(cfgRaw) as { routing?: { bindings?: Record<string, unknown> } };
    expect(cfgParsed.routing?.bindings?.["default"]).toBeUndefined();
    expect(cfgParsed.routing?.bindings?.["single-turn-cli"]).toBeUndefined();
    expect(cfgParsed.routing?.bindings?.["standalone-cli"]).toBeUndefined();
    await stub.close();
  });

  it("[Tier 2][F03] Provider apiKey and baseUrl do not fall back to inference.* config block", async () => {
    const env = await makeIsolatedEnv("f03-no-inference-fallback");
    const spy = createSpyOpenAiFetch();
    const INFERENCE_SECRET = "sk-inference-only-secret-should-not-leak-9988";

    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        socketPath: env.daemonSocketPath,
        tokenFile: env.daemonTokenPath,
        startIpcServer: false,
        skipBackgroundTimers: true,
        fetchImpl: spy.fetchImpl,
      });
      env.onDispose(() => daemon.stop());

      await daemon.getConfigStore().update({
        inference: {
          provider: "openai-compatible",
          preset: "custom",
          baseUrl: "http://127.0.0.1:19999/v1",
          model: "local-inference-model",
          apiKey: INFERENCE_SECRET,
        },
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            baseUrl: "",
            model: "gpt-4.1",
            apiKey: "",
          },
        },
      });
      await daemon.start();

      const router = daemon.getModelRouter();
      const openaiAdapter = router?.getProvider("openai");
      if (openaiAdapter) {
        const avail = await openaiAdapter.isAvailable();
        expect(avail.ok).toBe(false);
        const spec = openaiAdapter.getModelSpec("gpt-4.1");
        expect(spec.baseUrl).not.toContain("127.0.0.1:19999");
      }

      for (const call of spy.calls) {
        expect(call.url).not.toContain("127.0.0.1:19999");
        expect(call.headers["authorization"] ?? "").not.toContain(INFERENCE_SECRET);
      }
    });
  });

  it("[Tier 2][F03] Unified password-manager list and incognito/banking defaults hold across DataRoutingPolicy, ExclusionPolicy, and watch.ts", async () => {
    const env = await makeIsolatedEnv("f03-unified-exclusions");
    const routing = new DataRoutingPolicy({ home: env.homeDir, workspace: env.workspaceDir });
    const exclusion = new ExclusionPolicy({
      home: env.homeDir,
      workspace: env.workspaceDir,
      dataDir: env.dataDir,
    });

    const passwordManagers = [
      "KeePass",
      "KeePassXC",
      "1Password",
      "Bitwarden",
      "LastPass",
      "Dashlane",
      "Enpass",
    ];

    for (const pm of passwordManagers) {
      const routeDecision = routing.evaluate({
        apps: [pm],
        targetLocality: "remote-internet",
        targetProvider: "openai",
      });
      expect(routeDecision.allowed, `DataRoutingPolicy must block ${pm}`).toBe(false);
      expect(routeDecision.mode, `DataRoutingPolicy must lock ${pm} local-only`).toBe(
        "local-only",
      );

      expect(exclusion.isExcluded({ app: pm }), `ExclusionPolicy must exclude ${pm}`).toBe(true);
      expect(
        isPrivate({ app: pm, title: "Vault" }, []),
        `watch.isPrivate must treat ${pm} as private`,
      ).toBe(true);
    }

    // Default ExclusionPolicy must also block incognito/private browser windows & banking sites
    const incognitoProbe = {
      app: "chromium",
      url: "about:privatebrowsing",
      title: "New Incognito Window",
    } as { app?: string; url?: string; path?: string };
    expect(
      exclusion.isExcluded(incognitoProbe) ||
        exclusion.isExcluded({ app: "New Incognito Window" }),
    ).toBe(true);
    expect(
      exclusion.isExcluded({
        app: "firefox",
        url: "about:privatebrowsing",
      }) ||
        exclusion.isExcluded({
          title: "Private Browsing — Mozilla Firefox",
        }),
    ).toBe(true);
    expect(
      exclusion.isExcluded({
        app: "chromium",
        url: "https://online.chase.com/web/auth/dashboard",
      }),
    ).toBe(true);
    expect(
      exclusion.isExcluded({
        app: "firefox",
        url: "https://connect.secure.wellsfargo.com/auth/login",
      }),
    ).toBe(true);
  });

  it("[Tier 2][F03] settings.html memory notice does not make contradicted unconditional local-only/plain-JSON claims", async () => {
    await makeIsolatedEnv("f03-settings-html-truth");
    const settingsHtml = await settingsPageMarkup(REPO_ROOT);
    const secMemMatch = /<section id="sec-memory"[\s\S]*?<\/section>/i.exec(settingsHtml);
    expect(secMemMatch).not.toBeNull();
    const secMem = secMemMatch?.[0] ?? "";
    expect(secMem.toLowerCase()).not.toContain("never uploaded to any cloud");
    expect(secMem.toLowerCase()).not.toContain("in plain json");
  });
});
