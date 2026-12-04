import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { describeEffectiveInferenceLocality } from "../src/core/openaiBackend.ts";
import { buildSystemPrompt } from "../src/core/persona.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-badge-persona-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const TEST_ENV: EnvironmentFacts = {
  osName: "Linux",
  desktop: "KDE",
  home: "/home/tester",
  workspace: "/home/tester/workspace",
  userName: "Tester",
  commands: new Set(),
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("Off-Machine Badge Locality, Dynamic Persona Prompt & Settings Disclosures (F03.7)", () => {
  it("reports effective inference locality accurately across local, LAN, and cloud router bindings + daemon onRouteChanged", async () => {
    const defaults = new ConfigStore(join(tmpdir(), "nonexistent-badge-cfg.json")).value;
    const local = describeEffectiveInferenceLocality({
      inference: defaults.inference,
      binding: null,
      providers: defaults.providers,
    });
    expect(local.scope).toBe("local-gguf");
    expect(local.leavesMachine).toBe(false);

    const anthropic = describeEffectiveInferenceLocality({
      inference: defaults.inference,
      binding: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      providers: {
        ...defaults.providers,
        anthropic: { ...defaults.providers.anthropic, enabled: true },
      },
    });
    expect(anthropic.provider).toBe("anthropic");
    expect(anthropic.scope).toBe("remote-internet");
    expect(anthropic.leavesMachine).toBe(true);
    expect(anthropic.host).toBe("api.anthropic.com");

    const lanOpenAi = describeEffectiveInferenceLocality({
      inference: defaults.inference,
      binding: { provider: "openai", modelId: "qwen3.5", baseUrl: "http://192.168.1.44:1234/v1" },
      providers: defaults.providers,
    });
    expect(lanOpenAi.scope).toBe("private-lan");
    expect(lanOpenAi.leavesMachine).toBe(true);
    expect(lanOpenAi.host).toBe("192.168.1.44:1234");

    const remoteInf = {
      ...defaults.inference,
      provider: "openai-compatible" as const,
      baseUrl: "https://remote-llm.example.com/v1",
      model: "qwen3.5:27b",
    };
    const explicitLocalOverride = describeEffectiveInferenceLocality({
      inference: remoteInf,
      binding: { provider: "local-llama", modelId: "auto" },
      providers: defaults.providers,
    });
    expect(explicitLocalOverride.scope).toBe("local-gguf");
    expect(explicitLocalOverride.leavesMachine).toBe(false);

    const explicitCloudOverride = describeEffectiveInferenceLocality({
      inference: {
        ...defaults.inference,
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen3:8b",
      },
      binding: { provider: "openai", modelId: "gpt-4.1" },
      providers: {
        ...defaults.providers,
        openai: { ...defaults.providers.openai, enabled: true, baseUrl: "https://api.openai.com/v1" },
      },
    });
    expect(explicitCloudOverride.provider).toBe("openai");
    expect(explicitCloudOverride.scope).toBe("remote-internet");
    expect(explicitCloudOverride.leavesMachine).toBe(true);
    expect(explicitCloudOverride.host).toBe("api.openai.com");

    const dir = await makeTempDir();
    let routeNotifications = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      uiBridge: {
        onRouteChanged: () => {
          routeNotifications += 1;
        },
      },
    });
    await daemon.start();
    try {
      expect(daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          gemini: {
            enabled: true,
            baseUrl: "https://generativelanguage.googleapis.com",
            model: "gemini-2.5-flash",
            apiKey: "AIzaSyBadgeTest1234567890",
          },
        },
        routing: {
          ...daemon.getConfigStore().value.routing,
          bindings: {
            default: { provider: "gemini", modelId: "gemini-2.5-flash" },
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      expect(routeNotifications).toBeGreaterThanOrEqual(1);
      const effective = daemon.getEffectiveInferenceLocality();
      expect(effective.provider).toBe("gemini");
      expect(effective.scope).toBe("remote-internet");
      expect(effective.leavesMachine).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it("describes a binding's own address only for a provider that sends there", () => {
    const defaults = new ConfigStore(join(tmpdir(), "nonexistent-badge-cfg.json")).value;
    const providers = {
      ...defaults.providers,
      anthropic: { ...defaults.providers.anthropic, baseUrl: "https://anthropic.gateway.example" },
      gemini: { ...defaults.providers.gemini, baseUrl: "https://gemini.gateway.example" },
    };
    const proxy = "https://model-proxy.example.net";
    const hostOf = (binding: Parameters<typeof describeEffectiveInferenceLocality>[0]["binding"]) =>
      describeEffectiveInferenceLocality({ inference: defaults.inference, binding, providers })
        .host;

    // Anthropic and Gemini send to their configured address, whatever a binding says.
    expect(hostOf({ provider: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: proxy })).toBe(
      "anthropic.gateway.example",
    );
    expect(hostOf({ provider: "gemini", modelId: "gemini-2.5-pro", baseUrl: proxy })).toBe(
      "gemini.gateway.example",
    );
    // An OpenAI-compatible or MLX binding is sent to its own address (control).
    expect(hostOf({ provider: "openai", modelId: "other-model", baseUrl: proxy })).toBe(
      "model-proxy.example.net",
    );
    expect(hostOf({ provider: "mlx", modelId: "m", baseUrl: "http://127.0.0.1:9090" })).toBe(
      "127.0.0.1:9090",
    );
  });

  it("keeps local buildSystemPrompt 100% byte-identical and updates identity intro cleanly for off-machine models", () => {
    const baseline = buildSystemPrompt(TEST_ENV, "(none)", "en", 1);
    const localWithArg = buildSystemPrompt(TEST_ENV, "(none)", "en", 1, undefined, undefined, {
      provider: "local",
      scope: "local-gguf",
      host: null,
      leavesMachine: false,
    });
    expect(localWithArg).toBe(baseline);
    expect(baseline).toContain("open AI model on this computer");

    const cloudPrompt = buildSystemPrompt(TEST_ENV, "(excluded — off-machine model)", "en", 1, undefined, undefined, {
      provider: "openai",
      scope: "remote-internet",
      host: "api.openai.com",
      leavesMachine: true,
    });
    expect(cloudPrompt).not.toContain("open AI model on this computer");
    expect(cloudPrompt).toContain("opt-in off-machine model (openai on api.openai.com)");
    expect(cloudPrompt).toContain("saved personal memories stay excluded on this machine");
  });

  it("replaces over-broad local-only claims in settings.html while keeping strict CSP", async () => {
    const html = await readFile(join(process.cwd(), "src/renderer/settings.html"), "utf8");
    expect(html).not.toContain("never uploaded to any cloud");
    expect(html).not.toContain("Everything stays on your computer.");
    expect(html).not.toContain("nothing leaves your machine");
    expect(html).toContain("style-src 'self'");
  });

  it("honors ModelRouter overrides ahead of openai-compatible inference, records accurate CostAudit provider/model, and emits onRouteChanged on setActiveTask", async () => {
    const dir = await makeTempDir();
    let routeNotifications = 0;
    const seenUrls: string[] = [];
    const seenLocalitiesDuringTurn: string[] = [];
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        seenUrls.push(url);
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        seenLocalitiesDuringTurn.push(daemon.getEffectiveInferenceLocality().provider);
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "[[neutral]] Ok." } }] })}\n\ndata: [DONE]\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
      uiBridge: {
        onRouteChanged: () => {
          routeNotifications += 1;
        },
      },
    });
    await daemon.start();
    try {
      await daemon.getConfigStore().update({
        inference: {
          provider: "openai-compatible",
          preset: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "qwen3.5:27b",
          apiKey: "",
        },
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            enabled: true,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-test-override-1234567890",
          },
        },
        routing: {
          ...daemon.getConfigStore().value.routing,
          bindings: {
            cloudTask: { provider: "openai", modelId: "gpt-4.1" },
          },
        },
      });
      await daemon.getEngine()?.setInferenceBackend(daemon.getConfigStore().value.inference);
      daemon.syncRoutingAndOfflineFromConfig();

      // 1. Switching active taskId without modelOverride emits onRouteChanged
      const notifBeforeTaskSwitch = routeNotifications;
      const resTask = await daemon.sendChat({
        taskId: "cloudTask",
        text: "Hello bound task",
        cloudConsent: true,
      });
      expect(resTask.reply).toContain("Ok.");
      expect(routeNotifications).toBeGreaterThan(notifBeforeTaskSwitch);
      expect(seenUrls.some((u) => u.startsWith("https://api.openai.com/"))).toBe(true);
      expect(seenUrls.some((u) => u.startsWith("http://127.0.0.1:11434/"))).toBe(false);

      // 2. modelOverride "openai:gpt-4.1" on default task overrides local Ollama openai-compatible
      const beforeUrlsCount = seenUrls.length;
      await daemon.sendChat({
        taskId: "default",
        text: "Override to OpenAI",
        modelOverride: "openai:gpt-4.1",
        cloudConsent: true,
      });
      expect(seenUrls.slice(beforeUrlsCount).some((u) => u.startsWith("https://api.openai.com/"))).toBe(true);
      expect(seenLocalitiesDuringTurn[seenLocalitiesDuringTurn.length - 1]).toBe("openai");

      // 3. Unbound remote openai-compatible turn logs provider="openai" and modelId="qwen3.5:27b" (NOT local-llama:auto)
      await daemon.getConfigStore().update({
        inference: {
          provider: "openai-compatible",
          preset: "custom",
          baseUrl: "https://remote-llm.example.com/v1",
          model: "qwen3.5:27b",
          apiKey: "sk-remote-compat-1234567890",
        },
      });
      await daemon.getEngine()?.setInferenceBackend(daemon.getConfigStore().value.inference);
      daemon.syncRoutingAndOfflineFromConfig();
      await daemon.sendChat({
        taskId: "default",
        text: "Remote compat turn",
        cloudConsent: true,
      });
      const audits =
        daemon.getBrain()?.getSafetyServices().costAudit?.query({ kind: "model_call" }) ?? [];
      const compatAudit = audits[0];
      expect(compatAudit?.provider).toBe("openai");
      expect(compatAudit?.modelId).toBe("qwen3.5:27b");
      expect(compatAudit?.locality).toBe("remote-internet");
      expect(compatAudit?.disclosedTargets).toEqual(["openai:qwen3.5:27b"]);

      // 4. modelOverride "local-llama:auto" under remote openai-compatible routes to nativeLocalSession (NOT remote-llm.example.com)
      const remoteCountBeforeLocalOverride = seenUrls.filter((u) =>
        u.startsWith("https://remote-llm.example.com/"),
      ).length;
      const dryLocalRes = await daemon.sendChat({
        taskId: "default",
        text: "Dry run local override",
        modelOverride: "local-llama:auto",
        dryRun: true,
      });
      expect(dryLocalRes.dryRun).toBe(true);
      const rawEngine = daemon.getEngine();
      if (!rawEngine) throw new Error("Expected daemon engine");
      const engine = rawEngine as unknown as {
        nativeLocalSession: (s: string) => Promise<never>;
      };
      const origNative = engine.nativeLocalSession.bind(engine);
      let nativeCalled = 0;
      let localityInsideNative: string | null = null;
      engine.nativeLocalSession = async () => {
        nativeCalled += 1;
        localityInsideNative = daemon.getEffectiveInferenceLocality("default").scope;
        throw new Error("no-local-gguf-in-test");
      };
      try {
        await expect(
          daemon.sendChat({
            taskId: "default",
            text: "Keep this local",
            modelOverride: "local-llama:auto",
          }),
        ).rejects.toThrow("no-local-gguf-in-test");
      } finally {
        engine.nativeLocalSession = origNative;
      }
      expect(nativeCalled).toBe(1);
      expect(localityInsideNative).toBe("local-gguf");
      const remoteCountAfterLocalOverride = seenUrls.filter((u) =>
        u.startsWith("https://remote-llm.example.com/"),
      ).length;
      expect(remoteCountAfterLocalOverride).toBe(remoteCountBeforeLocalOverride);
      // Reverts cleanly back to unbound remote openai-compatible
      expect(daemon.getEffectiveInferenceLocality("default").provider).toBe("openai-compatible");
    } finally {
      await daemon.stop();
    }
  });
});
