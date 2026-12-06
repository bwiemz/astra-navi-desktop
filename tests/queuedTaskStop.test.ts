/**
 * A queued task's turn can be stopped without touching anyone else's: `Brain.cancelTask`,
 * which `AstraDaemon.runQueuedTask` calls when the queue aborts the job.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";

/** The brains a test made, ended before its folder is removed. */
const made: Brain[] = [];

/** A brain whose model writes nothing and only finishes when its turn is stopped. */
async function rig(dir: string): Promise<{ brain: Brain; prompted: string[]; stopped: string[] }> {
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const prompted: string[] = [];
  const stopped: string[] = [];
  const session = {
    prompt: async (text: string, options: { signal?: AbortSignal }): Promise<string> => {
      prompted.push(text);
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        options.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      stopped.push(text);
      return "";
    },
    decide: () => Promise.resolve({ claimed: { value: 0.09 } }),
  };
  const engine = new Proxy(
    {
      getHistory: () => [],
      session: () => Promise.resolve(session),
      meter: () => null,
      brainInfo: () =>
        Promise.resolve({ label: "Test brain", fileName: null, onDisk: true, loaded: true }),
    } as Record<string, unknown>,
    {
      get: (target, key: string) =>
        key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
    },
  );
  const environment: EnvironmentFacts = {
    userName: "tester",
    home: dir,
    workspace: join(dir, "workspace"),
    osName: "Linux",
    desktop: "KDE Plasma",
    commands: new Set(),
  };
  const brain = new Brain({
    config,
    memory: new MemoryStore(join(dir, "memory.json")),
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile: join(dir, "conversation.json"),
    emit: () => undefined,
  });
  made.push(brain);
  return { brain, prompted, stopped };
}

async function until(check: () => boolean): Promise<void> {
  for (let waited = 0; waited < 400 && !check(); waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(check()).toBe(true);
}

describe("Brain.cancelTask", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-cancel-task-"));
  });
  afterEach(async () => {
    // The finished turn's history is still being saved for a moment after it ends: ending her
    // waits for that save, as her stop does, so it is not cut off by the folder's removal.
    try {
      for (const brain of made.splice(0)) await brain.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
  });

  it("stops the queued task's turn while it is being written, and not another task's", async () => {
    const { brain, prompted, stopped } = await rig(dir);
    brain.send("Tidy the downloads folder", { taskId: "queue:job-1" });
    await until(() => prompted.length === 1);

    brain.cancelTask("queue:job-2");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped).toHaveLength(0);

    brain.cancelTask("queue:job-1");
    await brain.whenIdle();
    expect(stopped).toHaveLength(1);
  });

  it("drops the queued task while it waits behind the user's turn, leaving that turn running", async () => {
    const { brain, prompted, stopped } = await rig(dir);
    brain.send("What is on my calendar?", { taskId: "default" });
    await until(() => prompted.length === 1);
    brain.send("Tidy the downloads folder", { taskId: "queue:job-1" });

    brain.cancelTask("queue:job-1");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped).toHaveLength(0);

    brain.cancelTask("default");
    await brain.whenIdle();
    // The task's message never reached the model.
    expect(prompted).toHaveLength(1);
    expect(prompted.join("\n")).not.toContain("downloads");
  });
});
