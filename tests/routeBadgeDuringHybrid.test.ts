import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { offMachineConsentKey } from "../src/core/openaiBackend.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { startRecordingCloud } from "./helpers/recordingCloud.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * PRIVACY.md §3.2 (Visibility & Audit): the off-machine badge shows whenever a route leaves
 * the machine. The app redraws it when the daemon calls `uiBridge.onRouteChanged` (see
 * `src/main/index.ts`), so a `hybrid.run` call that goes out must notify when it starts and
 * again when it ends. The cloud is a recording stand-in on 127.0.0.1.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("off-machine route notifications during hybrid.run", () => {
  it("tells the app the route left the machine when a hybrid cloud call starts, and came back when it ends", async () => {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const dir = await mkdtemp(join(tmpdir(), "astra-route-badge-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    // What the badge would show at each notification, read as the app reads it.
    const notified: boolean[] = [];
    let daemonRef: AstraDaemon | null = null;
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      encryptionPassphrase: "route-badge-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
      fetchImpl: cloud.fetchImpl,
      uiBridge: {
        onRouteChanged: () => {
          if (daemonRef) notified.push(daemonRef.getEffectiveInferenceLocality().leavesMachine);
        },
      },
    });
    daemonRef = daemon;
    await daemon.start();
    cleanups.push(() => daemon.stop());
    useScriptedLocalModel(daemon, () => []);

    const store = daemon.getConfigStore();
    await store.update({
      providers: {
        ...store.value.providers,
        openai: {
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-4.1",
          apiKey: "sk-test-route-badge-0123456789abcdef",
        },
      },
    });
    daemon.syncRoutingAndOfflineFromConfig();
    const ctx: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
    const rpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(method);
      if (!handler) throw new Error(`no RPC handler for ${method}`);
      return handler(params, ctx);
    };
    await rpc("model.bindTask", { taskId: "research", provider: "openai", modelId: "gpt-4.1" });
    // The default task is still local: binding another task does not light the badge.
    expect(notified.at(-1)).toBe(false);
    notified.length = 0;

    const result = (await rpc("hybrid.run", {
      taskId: "research",
      query: "Compare two public sorting algorithms.",
      cloudConsent: true,
      // Consent names the model it was given for, as the app sends it.
      cloudConsentTarget: offMachineConsentKey({
        provider: "openai",
        scope: "remote-internet",
        host: "api.openai.com",
      }),
    })) as { usedCloud: boolean };

    expect(result.usedCloud).toBe(true);
    expect(cloud.modelRequests().length).toBeGreaterThan(0);
    expect(notified).toEqual([true, false]);
    expect(cloud.escapes()).toEqual([]);
  });
});
