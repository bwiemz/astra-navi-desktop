/**
 * The signs that a message is coming, from where they are given: the ask box on her own page,
 * and his voice. Each reaches the brain's warm-up; nothing is said of them while nobody is there.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { tellMessageComing } from "../src/main/bootstrap/mainRuntimeWiring.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function openPage(): Promise<CompanionPage> {
  const page = await openCompanionPage({
    model: { url: "astra-model://model/1/test-character.pmx", hash: "presence12345678" },
    seed: async ({ config }) => {
      await config.update({ noticeShown: true });
    },
  });
  cleanups.push(() => page.close());
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  await page.settle();
  return page;
}

describe("the ask box on her page", { timeout: testLimit(30_000) }, () => {
  it("tells of a message when it is opened or typed into, and not more often than that needs", async () => {
    const page = await openPage();
    const signs = (): number => page.calls("chat:soon").length;
    // The page open and lying there says nothing.
    expect(signs()).toBe(0);
    let now = 1_000_000;
    vi.spyOn(page.window.performance, "now").mockImplementation(() => now);
    vi.spyOn(performance, "now").mockImplementation(() => now);
    page.push("ui:focus-input");
    await page.settle();
    expect(page.byId("ask").hidden).toBe(false);
    expect(signs()).toBe(1);

    const input = page.byId("ask-input");
    const type = (): void => {
      input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    };
    type();
    now += 10_000;
    type();
    expect(signs()).toBe(1);
    // Left open for long: by now her brain may be asleep again.
    now += 60_000;
    type();
    expect(signs()).toBe(2);
  });

  it("does not go on saying she wakes up once her brain is ready and has nothing to answer", async () => {
    const page = await openPage();
    const setup = async (stage: "loading" | "ready"): Promise<void> => {
      page.push("brain:event", {
        type: "setup",
        stage,
        label: "Standard",
        progress: null,
      } satisfies BrainEvent);
      await page.settle();
    };
    await setup("loading");
    expect(page.byId("activity").hidden).toBe(false);
    await setup("ready");
    expect(page.byId("activity").hidden).toBe(true);
  });
});

describe("his voice", () => {
  async function voiceWith(needsName: boolean): Promise<{
    says: () => void;
    signs: ReturnType<typeof vi.fn<() => void>>;
  }> {
    const dir = await mkdtemp(join(tmpdir(), "astra-message-coming-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      voice: { ...config.value.voice, needsName, alwaysListening: false, speak: "never" },
    });
    const signs = vi.fn<() => void>();
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => null,
      sendToWindow: () => undefined,
      spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      onSpeechForHer: signs,
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    cleanups.push(() => controller.dispose());
    await controller.createVoice();
    const listener = controller.listener() as unknown as {
      warm: () => Promise<void>;
      options: { onState: (state: string) => void };
    };
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));
    // Listening alone is no message: it may be on from the start of the app.
    expect(signs).not.toHaveBeenCalled();
    return { says: () => listener.options.onState("hearing"), signs };
  }

  it("is a sign as soon as it is heard, when what he says is for her", async () => {
    const { says, signs } = await voiceWith(false);
    says();
    expect(signs).toHaveBeenCalledTimes(1);
  });

  it("is none while she waits to hear her name: it may be anyone's", async () => {
    const { says, signs } = await voiceWith(true);
    says();
    expect(signs).not.toHaveBeenCalled();
  });
});

describe("who is told", () => {
  it("is the daemon that answers him", () => {
    const soon = vi.fn();
    const daemon = {
      getBrainWarmUp: () => ({ soon }),
    } as unknown as Parameters<typeof tellMessageComing>[0];
    const messageComing = vi.fn(() => Promise.reject(new Error("Unknown method: chat.soon")));
    tellMessageComing(daemon, null);
    expect(soon).toHaveBeenCalledTimes(1);
    tellMessageComing(null, { messageComing });
    expect(messageComing).toHaveBeenCalledTimes(1);
    expect(soon).toHaveBeenCalledTimes(1);
    expect(() => tellMessageComing(null, null)).not.toThrow();
  });
});
