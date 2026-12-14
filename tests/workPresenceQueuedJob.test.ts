/**
 * A queued background job (`taskId: "queue:<jobId>"`) runs through the same brain and tool host
 * as a typed message, but it never moves her: no layout query, no flight. Asking the user to
 * approve something still works inside it, because the brain's own away flag stays false.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { DesktopLayout } from "../src/core/desktop.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import type { Sight } from "../src/core/sight.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import type { WorkPresencePort } from "../src/shared/workPresence.ts";

type Handler = { handler(input: unknown): Promise<string> };

interface Rig {
  brain: Brain;
  memory: MemoryStore;
  events: BrainEvent[];
  show: ReturnType<typeof vi.fn>;
  layout: ReturnType<typeof vi.fn>;
  file: string;
  /** What the model does when it is prompted: calls tools it was handed. */
  script: { onPrompt(functions: Record<string, Handler>): Promise<void> };
}

const made: Brain[] = [];

async function rig(dir: string): Promise<Rig> {
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const workspace = join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const file = join(workspace, "notes.txt");
  await writeFile(file, "hello");

  const events: BrainEvent[] = [];
  const script: Rig["script"] = { onPrompt: () => Promise.resolve() };
  const session = {
    prompt: async (_text: string, options: { functions: Record<string, Handler> }) => {
      await script.onPrompt(options.functions);
      return "";
    },
    decide: () => Promise.resolve({ claimed: { value: 0 } }),
  };
  const engine = new Proxy(
    { getHistory: () => [], session: () => Promise.resolve(session) } as Record<string, unknown>,
    {
      get: (target, key: string) =>
        key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
    },
  );
  const environment: EnvironmentFacts = {
    userName: "tester",
    home: dir,
    workspace,
    osName: "Linux",
    desktop: "KDE Plasma",
    commands: new Set(),
  };
  // One editor window that holds the workspace: reading a file in it is a reason to fly to it.
  const layoutResult: DesktopLayout = {
    windows: [
      {
        id: "w1",
        title: "workspace - Code",
        app: "code",
        active: true,
        minimized: false,
        pid: 1,
        fullScreen: false,
        dialog: false,
        x: 10,
        y: 20,
        width: 800,
        height: 600,
      },
    ],
    width: 1920,
    height: 1080,
  };
  const layout = vi.fn(() => Promise.resolve(layoutResult));
  const show = vi.fn(() => Promise.resolve("ready" as const));
  const presence = { canShow: () => true, show } as unknown as WorkPresencePort;
  const memory = new MemoryStore(join(dir, "memory.json"));
  const brain = new Brain({
    config,
    memory,
    environment,
    engine: engine as unknown as LocalEngine,
    historyFile: join(dir, "conversation.json"),
    desktop: {
      sight: { lookAtScreen: vi.fn() } as unknown as Sight,
      scriptDir: join(dir, "scratch"),
      adapter: { windowManager: { layout } } as unknown as PlatformAdapter,
    },
    directHands: {
      ide: {
        ideBridge: {
          listClients: () => [
            { ide: "vscode", workspaces: [workspace], lastSeenAt: "2026-12-13T10:00:00.000Z" },
          ],
        },
      },
    } as never,
    presence,
    emit: (event) => events.push(event),
  });
  made.push(brain);
  return { brain, memory, events, show, layout, file, script };
}

const NEEDS_ASKING = { command: "touch /nonexistent-ai-chan-test/marker", why: "a trial" };

describe("presence in a queued background job", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-queued-presence-"));
  });
  afterEach(async () => {
    try {
      for (const brain of made.splice(0)) await brain.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
    }
  });

  async function readFileIn(r: Rig, taskId?: string): Promise<string> {
    let result = "";
    r.script.onPrompt = async (functions) => {
      const read = functions[TOOLS.readFile];
      if (!read) throw new Error("her tools were not handed over");
      result = await read.handler({ path: r.file });
    };
    r.brain.send("read my notes", taskId ? { taskId } : {});
    await r.brain.whenIdle();
    return result;
  }

  it("moves her for a normal turn", async () => {
    const r = await rig(dir);
    expect(await readFileIn(r)).toContain("hello");
    expect(r.layout).toHaveBeenCalledTimes(1);
    expect(r.show).toHaveBeenCalledTimes(1);
  });

  it("does not move her for a queued job: no layout query, no flight", async () => {
    const r = await rig(dir);
    expect(await readFileIn(r, "queue:job-1")).toContain("hello");
    expect(r.layout).not.toHaveBeenCalled();
    expect(r.show).not.toHaveBeenCalled();
  });

  it("moves her again for the next normal turn after a queued job", async () => {
    const r = await rig(dir);
    await readFileIn(r, "queue:job-1");
    await readFileIn(r);
    expect(r.show).toHaveBeenCalledTimes(1);
  });

  it("I2: never goes to a window the memory's exclusion rules cover, set after she started", async () => {
    const r = await rig(dir);
    // The brain was built with no rules; they arrive later, as the runtime sets them.
    r.memory.setExclusionPolicy(new ExclusionPolicy({ apps: ["code"] }));
    expect(await readFileIn(r)).toContain("hello");
    expect(r.layout).toHaveBeenCalledTimes(1);
    expect(r.show).not.toHaveBeenCalled();
  });

  it("still asks the user to approve inside a queued job: it is not an away turn", async () => {
    const r = await rig(dir);
    let result = "";
    r.script.onPrompt = async (functions) => {
      const run = functions[TOOLS.runCommand];
      if (!run) throw new Error("her tools were not handed over");
      const running = run.handler(NEEDS_ASKING);
      await vi.waitFor(() => expect(r.events.some((e) => e.type === "permission")).toBe(true));
      const question = r.events.find((e) => e.type === "permission");
      if (question?.type === "permission") r.brain.answerPermission(question.request.id, "deny");
      result = await running;
    };
    r.brain.send("tidy up", { taskId: "queue:job-2" });
    await r.brain.whenIdle();
    expect(result).toMatch(/^The user said no to this\./);
    expect(result).not.toMatch(/say-so on the PC's own screen/);
  });
});
