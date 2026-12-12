import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type {
  FastVoiceCommandContext,
  FastVoiceCommandResult,
} from "../src/core/fastVoiceCommands.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

type BuildWatchStub = NonNullable<FastVoiceCommandContext["buildWatch"]>;
type OrdersStub = NonNullable<FastVoiceCommandContext["standingOrders"]>;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface ListenerInternal {
  warm: () => Promise<void>;
  options: { onUtterance: (text: string) => void };
}

describe("desktop voice with the daemon in the same process", () => {
  // Spec §6: both call sites of the fast path see the build watch, the desktop's included.
  it("answers 'what are you watching?' and 'stop watching' from her own record", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-build-watch-voice-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      handsOff: false,
      voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
    });

    const cancelled: string[] = [];
    const watch = {
      list: () => [
        {
          id: "cmt-1",
          projectName: "Orbit",
          branch: "main",
          status: "watching",
          endsAt: "2026-12-12T18:00:00.000Z",
          promise: "p",
        },
      ],
      describe: () => "I'm watching the Orbit build on main until 18:00.",
      cancel: async (idOrName: string) => {
        cancelled.push(idOrName);
        return { ok: true, commitment: { subject: { projectName: "Orbit" } } };
      },
    } as unknown as BuildWatchStub;
    const orders = {
      list: () => [{ id: "o1", title: "disk space" }],
      cancel: async () => true,
    } as unknown as OrdersStub;
    // The daemon starts after the voice does: the getters are read when she is spoken to.
    const daemon: { watch: BuildWatchStub | null; orders: OrdersStub | null } = {
      watch: null,
      orders: null,
    };

    const results: FastVoiceCommandResult[] = [];
    const brainCalls: string[] = [];
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            brainCalls.push(text);
          },
          standingPolicy: () => ({ workspace: dir, handsOff: false }),
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      buildWatch: () => daemon.watch,
      standingOrders: () => daemon.orders,
      fastVoice: { onResult: (res) => results.push(res) },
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
    const listener = controller.listener() as unknown as ListenerInternal;
    listener.warm = async () => undefined;
    controller.setListening(true);
    await vi.waitFor(() => expect(controller.listening()).toBe(true));
    daemon.watch = watch;
    daemon.orders = orders;

    listener.options.onUtterance("what are you watching");
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(results[0]).toMatchObject({
      matched: true,
      commandKind: "watch",
      reply:
        "I'm watching the Orbit build on main until 18:00. I'm also keeping watch on: disk space.",
    });

    listener.options.onUtterance("stop watching the orbit build");
    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results[1]).toMatchObject({ matched: true, reply: "Stopped watching the Orbit build." });
    expect(cancelled).toEqual(["orbit"]);
    expect(brainCalls).toEqual([]);
  });
});
