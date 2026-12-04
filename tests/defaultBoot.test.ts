import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-default-boot-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("Default Boot Security Baseline (F03.1 & F08b)", () => {
  it("defaults all cloud providers to disabled and inference to local", () => {
    const defaults = new ConfigStore("/tmp/nonexistent-default-boot.json").value;
    expect(defaults.inference.provider).toBe("local");
    expect(defaults.providers.openai.enabled).toBe(false);
    expect(defaults.providers.anthropic.enabled).toBe(false);
    expect(defaults.providers.gemini.enabled).toBe(false);
    expect(defaults.listeners.localApi.enabled).toBe(false);
    expect(defaults.listeners.localApi.host).toBe("127.0.0.1");
    expect(defaults.listeners.localApi.bearerToken).toBe("");
    expect(defaults.listeners.mcpServer.enabled).toBe(false);
    expect(defaults.listeners.mcpServer.host).toBe("127.0.0.1");
    expect(defaults.listeners.mcpServer.bearerToken).toBe("");
    expect(defaults.listeners.a2a.enabled).toBe(false);
    expect(defaults.listeners.a2a.lanOptIn).toBe(false);
    expect(defaults.listeners.a2a.host).toBe("127.0.0.1");
    expect(defaults.listeners.wyoming.enabled).toBe(false);
    expect(defaults.listeners.wyoming.lanOptIn).toBe(false);
    expect(defaults.listeners.wyoming.host).toBe("127.0.0.1");
    expect(defaults.tier10.signedPlugins).toBe(false);
    expect(defaults.tier10.nightlyHygiene).toBe(false);
    expect(defaults.wave2.enabledPlugins).toEqual([]);
    expect(defaults.connectors.files).toEqual({
      enabled: false,
      scopeConfirmed: false,
      scopeConfirmedAt: null,
      sources: [],
      approvedRoots: [],
    });
    for (const key of ["email", "chat", "browser", "calendar", "transcript", "screenTimeline"] as const) {
      expect(defaults.connectors[key]).toEqual({
        enabled: false,
        scopeConfirmed: false,
        scopeConfirmedAt: null,
        sources: [],
      });
    }
  });

  it("boots AstraDaemon with zero cloud providers registered and local-gguf effective locality", async () => {
    const dir = await makeTempDir();
    let fetchCalls = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("Unexpected network request during local default boot");
      },
    });
    await daemon.start();
    try {
      const loc = daemon.getEffectiveInferenceLocality();
      expect(loc.provider).toBe("local");
      expect(loc.scope).toBe("local-gguf");
      expect(loc.leavesMachine).toBe(false);

      const router = daemon.getEngine()?.getModelRouter();
      if (!router) throw new Error("Expected ModelRouter");
      const catalog = router.listCatalog();
      const cloudEntries = catalog.registeredProviders.filter(
        (p) => p === "openai" || p === "anthropic" || p === "gemini",
      );
      expect(cloudEntries).toEqual([]);

      await expect(
        router.dispatch({
          taskId: "default",
          providerOverride: "openai",
          modelId: "gpt-4.1",
          dataClassification: "workspace",
          messages: [{ role: "user", content: "hello" }],
        }),
      ).rejects.toThrow();

      await expect(
        router.dispatch({
          taskId: "default",
          providerOverride: "anthropic",
          modelId: "claude-sonnet-4-5",
          dataClassification: "workspace",
          messages: [{ role: "user", content: "hello" }],
        }),
      ).rejects.toThrow();

      await expect(
        router.dispatch({
          taskId: "default",
          providerOverride: "gemini",
          modelId: "gemini-2.5-flash",
          dataClassification: "workspace",
          messages: [{ role: "user", content: "hello" }],
        }),
      ).rejects.toThrow();

      expect(fetchCalls).toBe(0);

      const listenersStatus = daemon.getListenersStatus();
      expect(listenersStatus.localApi.enabled).toBe(false);
      expect(listenersStatus.localApi.running).toBe(false);
      expect(listenersStatus.localApi.baseUrl).toBeNull();
      expect(listenersStatus.mcpServer.enabled).toBe(false);
      expect(listenersStatus.mcpServer.running).toBe(false);
      expect(listenersStatus.mcpServer.baseUrl).toBeNull();
      expect(listenersStatus.a2a.enabled).toBe(false);
      expect(listenersStatus.a2a.running).toBe(false);
      expect(listenersStatus.a2a.baseUrl).toBeNull();
      expect(listenersStatus.wyoming.enabled).toBe(false);
      expect(listenersStatus.wyoming.running).toBe(false);
      expect(listenersStatus.wyoming.baseUrl).toBeNull();

      const ecoHealth = (await daemon.getRegisteredRpcHandler("ecosystem.health")?.(
        {},
        { emitEvent: () => undefined },
      )) as Record<string, unknown>;
      expect(ecoHealth.apiUrl).toBeNull();
      expect(ecoHealth.mcpUrl).toBeNull();
      expect(ecoHealth.a2aUrl).toBeNull();
      expect(ecoHealth.wyomingAddress).toBeNull();

      const pluginReg = daemon.getPluginRegistry();
      expect(pluginReg?.enabled).toBe(false);
      expect(pluginReg?.list()).toEqual([]);
      expect(pluginReg?.listApprovedDeclaredTools()).toEqual([]);
      const listedPlugins = (await daemon.getRegisteredRpcHandler("plugins.list")?.(
        {},
        { emitEvent: () => undefined },
      )) as Array<{ id: string; approved: boolean; signedPluginsEnabled: boolean }>;
      expect(listedPlugins.length).toBeGreaterThanOrEqual(7);
      expect(listedPlugins.every((p) => !p.approved && !p.signedPluginsEnabled)).toBe(true);

      const connMgr = daemon.getConnectorManager();
      expect(connMgr).not.toBeNull();
      const listedConnectors = connMgr?.listConnectors() ?? [];
      expect(listedConnectors).toHaveLength(7);
      expect(listedConnectors.every((c) => !c.enabled && !c.scopeConfirmed)).toBe(true);
      expect(daemon.getScreenTimeline()?.enabled).toBe(false);
      expect(daemon.getScreenTimeline()?.isActive).toBe(false);
      expect(await connMgr?.ingestAll()).toMatchObject({ ingested: 0, records: [] });
      expect(daemon.getDreamingStatus()).toMatchObject({
        enabled: false,
        localOnly: true,
        running: false,
      });
      expect(daemon.getConfigStore().value.offline.autoDetect).toBe(false);
      expect(daemon.getOfflineCoordinator()?.getState().autoDetect).toBe(false);
      expect(fetchCalls).toBe(0);
    } finally {
      await daemon.stop();
    }
  });

  it("unregisters a cloud provider on runtime config update and fails closed afterward", async () => {
    const dir = await makeTempDir();
    let fetchCalls = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await daemon.start();
    try {
      const router = daemon.getEngine()?.getModelRouter();
      if (!router) throw new Error("Expected ModelRouter");
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            enabled: true,
            apiKey: "sk-test-1234567890",
            model: "gpt-4.1",
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      expect(router.listCatalog().registeredProviders.includes("openai")).toBe(true);

      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            ...daemon.getConfigStore().value.providers.openai,
            enabled: false,
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();
      expect(router.listCatalog().registeredProviders.includes("openai")).toBe(false);

      await expect(
        router.dispatch({
          taskId: "default",
          providerOverride: "openai",
          modelId: "gpt-4.1",
          dataClassification: "workspace",
          messages: [{ role: "user", content: "hi" }],
        }),
      ).rejects.toThrow();
      expect(fetchCalls).toBe(0);

      const listenersStatus = daemon.getListenersStatus();
      expect(listenersStatus.localApi.enabled).toBe(false);
      expect(listenersStatus.localApi.running).toBe(false);
      expect(listenersStatus.localApi.baseUrl).toBeNull();
      expect(listenersStatus.mcpServer.enabled).toBe(false);
      expect(listenersStatus.mcpServer.running).toBe(false);
      expect(listenersStatus.mcpServer.baseUrl).toBeNull();
      expect(listenersStatus.a2a.enabled).toBe(false);
      expect(listenersStatus.a2a.running).toBe(false);
      expect(listenersStatus.a2a.baseUrl).toBeNull();
      expect(listenersStatus.wyoming.enabled).toBe(false);
      expect(listenersStatus.wyoming.running).toBe(false);
      expect(listenersStatus.wyoming.baseUrl).toBeNull();

      const ecoHealth = (await daemon.getRegisteredRpcHandler("ecosystem.health")?.(
        {},
        { emitEvent: () => undefined },
      )) as Record<string, unknown>;
      expect(ecoHealth.apiUrl).toBeNull();
      expect(ecoHealth.mcpUrl).toBeNull();
      expect(ecoHealth.a2aUrl).toBeNull();
      expect(ecoHealth.wyomingAddress).toBeNull();

      const pluginReg = daemon.getPluginRegistry();
      expect(pluginReg?.enabled).toBe(false);
      expect(pluginReg?.list()).toEqual([]);
      expect(pluginReg?.listApprovedDeclaredTools()).toEqual([]);
      const listedPlugins = (await daemon.getRegisteredRpcHandler("plugins.list")?.(
        {},
        { emitEvent: () => undefined },
      )) as Array<{ id: string; approved: boolean; signedPluginsEnabled: boolean }>;
      expect(listedPlugins.length).toBeGreaterThanOrEqual(7);
      expect(listedPlugins.every((p) => !p.approved && !p.signedPluginsEnabled)).toBe(true);

      const connMgr = daemon.getConnectorManager();
      expect(connMgr).not.toBeNull();
      const listedConnectors = connMgr?.listConnectors() ?? [];
      expect(listedConnectors).toHaveLength(7);
      expect(listedConnectors.every((c) => !c.enabled && !c.scopeConfirmed)).toBe(true);
      expect(daemon.getScreenTimeline()?.enabled).toBe(false);
      expect(daemon.getScreenTimeline()?.isActive).toBe(false);
      expect(await connMgr?.ingestAll()).toMatchObject({ ingested: 0, records: [] });
      expect(daemon.getDreamingStatus()).toMatchObject({
        enabled: false,
        localOnly: true,
        running: false,
      });
      expect(daemon.getConfigStore().value.offline.autoDetect).toBe(false);
      expect(daemon.getOfflineCoordinator()?.getState().autoDetect).toBe(false);
      expect(fetchCalls).toBe(0);
    } finally {
      await daemon.stop();
    }
  });
});
