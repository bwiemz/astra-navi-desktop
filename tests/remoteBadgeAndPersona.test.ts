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
});
