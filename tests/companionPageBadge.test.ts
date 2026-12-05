import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { startRecordingCloud, type RecordingCloud } from "./helpers/recordingCloud.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * The badge in her own window that says a reply is being made off this computer
 * (`#remote-inference-badge`), on the real page (`tests/helpers/rendererHarness.ts`).
 *
 * Nothing here sets the badge's state by hand. A real `AstraDaemon` is given a route the way
 * the app gives it one (the `model.bindTask` call, a changed inference server, a one-turn
 * override on a message), the daemon says its route changed, and the window is sent the state
 * the daemon reports (`getEffectiveInferenceLocality()`), which the page's own code draws.
 * Providers keep their real addresses and are answered by a recorder on 127.0.0.1.
 */

const BADGE = "remote-inference-badge";
// A fake key: nothing real is reached.
const FAKE_OPENAI_KEY = "sk-test-badge-page-0123456789abcdef";

let page: CompanionPage | null = null;
let cloud: RecordingCloud | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  try {
    await closing?.close();
  } finally {
    await cloud?.close();
    cloud = null;
  }
});

async function open(): Promise<{ companion: CompanionPage; recorder: RecordingCloud }> {
  const recorder = await startRecordingCloud();
  cloud = recorder;
  const companion = await openCompanionPage({
    daemon: { fetchImpl: recorder.fetchImpl },
    // Her local model, without loading one: a turn kept on this computer has something to run.
    beforeLoad: ({ daemon }) => {
      useScriptedLocalModel(daemon, () => []);
    },
  });
  page = companion;
  return { companion, recorder };
}

function rpcOn(companion: CompanionPage) {
  const context: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
  return async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const handler = companion.daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`no RPC handler for ${method}`);
    return handler(params, context);
  };
}

/** What the user sees of the badge now. */
function badge(companion: CompanionPage): {
  shown: boolean;
  text: string;
  scope: string | undefined;
  title: string;
} {
  const element = companion.byId(BADGE);
  return {
    shown: companion.isShown(BADGE),
    text: companion.text(BADGE),
    scope: element.dataset["scope"],
    title: element.title,
  };
}

async function enableOpenAi(companion: CompanionPage): Promise<void> {
  await companion.config.update({
    providers: {
      ...companion.config.value.providers,
      openai: {
        enabled: true,
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: FAKE_OPENAI_KEY,
      },
    },
  });
  companion.daemon.syncRoutingAndOfflineFromConfig();
  await companion.settle();
}

describe("her window: the badge for a reply made off this computer", () => {
  it("is not shown while she runs on this computer, appears naming the provider once her task is bound to one, and goes when it is unbound", async () => {
    const { companion, recorder } = await open();
    const rpc = rpcOn(companion);
    expect(companion.daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);
    expect(badge(companion)).toMatchObject({ shown: false, text: "" });

    // Switching a provider on sends nothing anywhere: she still runs here.
    await enableOpenAi(companion);
    expect(badge(companion).shown).toBe(false);

    // A different task bound to the provider leaves the task she talks on alone.
    await rpc("model.bindTask", { taskId: "research", provider: "openai", modelId: "gpt-4.1" });
    await companion.settle();
    expect(badge(companion).shown).toBe(false);

    await rpc("model.bindTask", { taskId: "default", provider: "openai", modelId: "gpt-4.1" });
    await companion.settle();
    const route = companion.daemon.getEffectiveInferenceLocality();
    expect(route).toMatchObject({
      provider: "openai",
      scope: "remote-internet",
      host: "api.openai.com",
      leavesMachine: true,
    });
    expect(badge(companion)).toEqual({
      shown: true,
      text: "External API: api.openai.com",
      scope: "remote-internet",
      title: `Inference is leaving this machine: ${route.label}`,
    });

    await rpc("model.unbindTask", { taskId: "default" });
    await companion.settle();
    expect(companion.daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);
    expect(badge(companion)).toMatchObject({ shown: false, text: "" });

    // Nothing was sent to the provider by any of this, and nothing tried to leave.
    expect(recorder.modelRequests()).toEqual([]);
    expect(recorder.escapes()).toEqual([]);
    expect(companion.refusedRequests).toEqual([]);
  });

  it("names a model on the home network as off this PC, with its own address", async () => {
    const { companion, recorder } = await open();
    const rpc = rpcOn(companion);
    await enableOpenAi(companion);

    // An address on a private network; it is only described here, never reached.
    await rpc("model.bindTask", {
      taskId: "default",
      provider: "openai",
      modelId: "qwen3.5",
      baseUrl: "http://10.20.30.40:1234/v1",
    });
    await companion.settle();
    const route = companion.daemon.getEffectiveInferenceLocality();
    expect(route).toMatchObject({ scope: "private-lan", leavesMachine: true });
    expect(badge(companion)).toEqual({
      shown: true,
      text: "Off-PC LAN: 10.20.30.40:1234",
      scope: "private-lan",
      title: `Inference is leaving this machine: ${route.label}`,
    });
    expect(recorder.requests()).toEqual([]);
    expect(recorder.escapes()).toEqual([]);
    expect(companion.refusedRequests).toEqual([]);
  });

  it("follows the inference server: shown for one on the internet, not shown for one on this computer", async () => {
    const { companion, recorder } = await open();
    const engine = companion.daemon.getEngine();
    if (!engine) throw new Error("expected the daemon's engine");
    // What the app does when the inference server is changed in Settings.
    const useServer = async (baseUrl: string): Promise<void> => {
      await companion.config.update({
        inference: {
          provider: "openai-compatible",
          preset: "custom",
          baseUrl,
          model: "qwen3.5:27b",
          apiKey: "",
        },
      });
      await engine.setInferenceBackend(companion.config.value.inference);
      companion.daemon.syncRoutingAndOfflineFromConfig();
      await companion.settle();
    };

    await useServer("https://remote-llm.example.com/v1");
    const route = companion.daemon.getEffectiveInferenceLocality();
    expect(route).toMatchObject({
      provider: "openai-compatible",
      scope: "remote-internet",
      host: "remote-llm.example.com",
      leavesMachine: true,
    });
    expect(badge(companion)).toEqual({
      shown: true,
      text: "External API: remote-llm.example.com",
      scope: "remote-internet",
      title: `Inference is leaving this machine: ${route.label}`,
    });

    // A server on this computer is not "off this machine".
    await useServer("http://127.0.0.1:11434/v1");
    expect(companion.daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);
    expect(badge(companion)).toMatchObject({ shown: false, text: "" });

    expect(recorder.escapes()).toEqual([]);
    expect(companion.refusedRequests).toEqual([]);
  });

  it("comes up for the one message sent to a provider and goes again when that reply is done", async () => {
    const { companion, recorder } = await open();
    await enableOpenAi(companion);
    expect(badge(companion).shown).toBe(false);

    // What the window shows while the provider is being asked, read from inside its answer.
    const duringTheCall: ReturnType<typeof badge>[] = [];
    recorder.setResponder(async (request) => {
      if (request.host !== "api.openai.com") return undefined;
      await companion.settle();
      duringTheCall.push(badge(companion));
      return undefined;
    });

    const sent = await companion.daemon.sendChat({
      taskId: "default",
      text: "Say hello.",
      modelOverride: "openai:gpt-4.1",
      cloudConsent: true,
    });
    await companion.settle();

    expect(sent.reply).toContain("Cloud reply.");
    expect(recorder.modelRequests().length).toBeGreaterThan(0);
    expect(duringTheCall.length).toBeGreaterThan(0);
    for (const seen of duringTheCall) {
      expect(seen).toMatchObject({
        shown: true,
        text: "External API: api.openai.com",
        scope: "remote-internet",
      });
    }
    // The reply is on the page, and the badge is gone with the override.
    expect(companion.text("reply")).toContain("Cloud reply.");
    expect(companion.daemon.getEffectiveInferenceLocality().leavesMachine).toBe(false);
    expect(badge(companion)).toMatchObject({ shown: false, text: "" });

    // The next message is kept here: nothing more reaches the provider.
    const before = recorder.modelRequests().length;
    const local = await companion.daemon.sendChat({ taskId: "default", text: "And again." });
    await companion.settle();
    expect(local.reply).toContain("LOCAL-REPLY");
    expect(recorder.modelRequests().length).toBe(before);
    expect(badge(companion).shown).toBe(false);
    expect(recorder.escapes()).toEqual([]);
    expect(companion.refusedRequests).toEqual([]);
  });

  it("comes up while a hybrid task asks its provider and goes when the task is back on this computer", async () => {
    const { companion, recorder } = await open();
    const rpc = rpcOn(companion);
    await enableOpenAi(companion);
    await rpc("model.bindTask", { taskId: "research", provider: "openai", modelId: "gpt-4.1" });
    await companion.settle();
    expect(badge(companion).shown).toBe(false);

    const duringTheCall: boolean[] = [];
    recorder.setResponder(async (request) => {
      if (request.host !== "api.openai.com") return undefined;
      await companion.settle();
      duringTheCall.push(badge(companion).shown);
      return undefined;
    });
    const { offMachineConsentKey } = await import("../src/core/openaiBackend.ts");
    const result = (await rpc("hybrid.run", {
      taskId: "research",
      query: "Compare two public sorting algorithms.",
      cloudConsent: true,
      cloudConsentTarget: offMachineConsentKey({
        provider: "openai",
        scope: "remote-internet",
        host: "api.openai.com",
      }),
    })) as { usedCloud: boolean };
    await companion.settle();

    expect(result.usedCloud).toBe(true);
    expect(duringTheCall.length).toBeGreaterThan(0);
    expect(duringTheCall.every((shown) => shown)).toBe(true);
    expect(badge(companion)).toMatchObject({ shown: false, text: "" });
    expect(recorder.escapes()).toEqual([]);
  });
});
