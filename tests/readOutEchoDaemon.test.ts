/**
 * Words heard over her read-out may be her own echo (G26). Attached to her daemon, the desktop
 * sends them with `overReadOut`, and the daemon keeps the same rule: the flag crosses chat.send
 * (the attached client's payload) and her queued path's fast try and brain.send both keep it.
 * The client is a stand-in; the daemon runs for real on a temp dir with a fake model, and no
 * pipe or socket is opened by the test itself.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import type { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
});

describe("the attached client's chat.send payload", () => {
  function clientWithCalls(): { client: AttachedDaemonClient; calls: Record<string, unknown>[] } {
    const calls: Record<string, unknown>[] = [];
    const ipc = {
      call: vi.fn((method: string, params: Record<string, unknown>) => {
        if (method === "chat.send") calls.push(params);
        return Promise.resolve({ ok: true, taskId: "default", reply: "" });
      }),
    } as unknown as DaemonIpcClient;
    return { client: new AttachedDaemonClient({ createClient: () => ipc }), calls };
  }

  it("carries overReadOut: true when it is given", async () => {
    const { client, calls } = clientWithCalls();
    await client.sendChat({ text: "stop", spoken: true, overReadOut: true });
    expect(calls).toEqual([{ text: "stop", spoken: true, overReadOut: true }]);
  });

  it("leaves it out otherwise, and for anything but true", async () => {
    const { client, calls } = clientWithCalls();
    await client.sendChat({ text: "stop", spoken: true });
    await client.sendChat({ text: "stop", spoken: true, overReadOut: false });
    expect(calls).toEqual([
      { text: "stop", spoken: true },
      { text: "stop", spoken: true },
    ]);
  });
});

describe("her queued path (sendChat)", () => {
  let root: string;
  let prevKeyring: string | undefined;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "astra-read-out-echo-"));
    prevKeyring = process.env["ASTRA_NAVI_NO_OS_KEYRING"];
    process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
    cleanups.push(() => {
      if (prevKeyring === undefined)
        Reflect.deleteProperty(process.env, "ASTRA_NAVI_NO_OS_KEYRING");
      else process.env["ASTRA_NAVI_NO_OS_KEYRING"] = prevKeyring;
      return rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    });
  });

  async function startDaemon(): Promise<AstraDaemon> {
    const sse = JSON.stringify({ choices: [{ delta: { content: "[[neutral]] Heard." } }] });
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      socketPath: join(root, "daemon.sock"),
      tokenFile: join(root, "daemon.token"),
      // Given so that no `whoami.exe` runs on Windows.
      principal: "test",
      skipBackgroundTimers: true,
      encryptionPassphrase: "read-out-echo-test-passphrase",
      fetchImpl: async (_input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (body.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(`data: ${sse}\n\ndata: [DONE]\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    await daemon.getConfigStore().update({
      inference: {
        provider: "openai-compatible",
        preset: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "test-model",
        apiKey: "",
      },
    });
    await daemon.getEngine()?.setInferenceBackend(daemon.getConfigStore().value.inference);
    daemon.syncRoutingAndOfflineFromConfig();
    return daemon;
  }

  it(
    "a flagged 'set a 5 minute timer' sets no timer and reaches the brain with the flag",
    async () => {
      const daemon = await startDaemon();
      const brain = daemon.getBrain();
      if (!brain) throw new Error("no brain");
      const send = vi.spyOn(brain, "send");

      await daemon.sendChat({ text: "set a 5 minute timer", spoken: true, overReadOut: true });

      // The brain's send proves the words were handled: only now does "no timer" mean something.
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[1]).toMatchObject({ overReadOut: true });
      expect(daemon.getFastVoiceTimers()?.listActive()).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "the same words unflagged set the timer and never reach the brain; an unflagged send has no flag key",
    async () => {
      const daemon = await startDaemon();
      const brain = daemon.getBrain();
      if (!brain) throw new Error("no brain");
      const send = vi.spyOn(brain, "send");

      const timer = await daemon.sendChat({ text: "set a 5 minute timer", spoken: true });
      expect(timer.reply).not.toBe("");
      expect(daemon.getFastVoiceTimers()?.listActive()).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();

      await daemon.sendChat({ text: "tell me a story", spoken: true });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[1]).not.toHaveProperty("overReadOut");
    },
    testLimit(30_000),
  );
});
