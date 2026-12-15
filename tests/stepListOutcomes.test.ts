import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TOOLS } from "../src/core/permissions.ts";
import {
  type Step,
  cleanStepLabel,
  stepAnswer,
  stepAnswered,
  stepAsked,
  stepDone,
  stepEnded,
} from "../src/renderer/src/conversation.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { useScriptedLocalModel, type ScriptedCall } from "./helpers/scriptedLocalModel.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * The trail of steps in her reply balloon says what really happened to each step:
 *
 * - a question he answered no to reads "You said no", wherever he said it (her window, the
 *   daemon's `permission.answer`, an attached window), and "Not answered" is left for a
 *   question nobody answered;
 * - a step whose tool did nothing ("No control matches …", "Nothing was clicked …") reads
 *   "Didn't work", with a cross in place of its tick, and "Allowed, but didn't work" when he
 *   had said yes to it first.
 *
 * Both were seen wrong in live runs: "Working: click ✓" for a click that clicked nothing, and
 * "Not answered" for an ask the driver denied through the daemon.
 */

/** What the trail shows: each settled step's words and the page's own mark, if it has one. */
function shown(steps: Step[]): [string, string | null][] {
  return steps
    .filter((step) => step.kind !== "asking")
    .map((step) => [step.label, stepAnswer(step)]);
}

describe("the trail's words for how a question ended", () => {
  it('says "You said no" when her brain reports his no, though it was not given in this window', () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    // Nothing was pressed here: the no came through the daemon, the phone or another window.
    stepAnswered(steps, "q1", false, undefined, "said-no");
    expect(shown(steps)).toEqual([["Run this command", "You said no"]]);
  });

  it('still says "Not answered" for a question that ended with no answer from anyone', () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Run this command?");
    stepAnswered(steps, "q1", false, undefined);
    expect(shown(steps)).toEqual([["Run this command", "Not answered"]]);
  });
});

describe("the trail's words for a step whose tool did nothing", () => {
  it('says "Didn\'t work" for it, and nothing for a step that worked', () => {
    const steps: Step[] = [];
    const clicked = stepDone(steps, "Working: click");
    expect(stepEnded(clicked, false)).toBe(true);
    const typed = stepDone(steps, "Working: type");
    expect(stepEnded(typed, true)).toBe(false);
    expect(shown(steps)).toEqual([
      ["Working: click", "Didn't work"],
      ["Working: type", null],
    ]);
    expect(clicked.didNotWork).toBe(true);
    expect(typed.didNotWork).toBeUndefined();
  });

  it('says "Allowed, but didn\'t work" for a step he said yes to that then did nothing', () => {
    const steps: Step[] = [];
    stepAsked(steps, "q1", "Click in Firefox?");
    stepAnswered(steps, "q1", true, "allow");
    const step = stepDone(steps, "Working: click");
    expect(stepEnded(step, false)).toBe(true);
    expect(shown(steps)).toEqual([["Working: click", "Allowed, but didn't work"]]);
  });

  it("changes nothing when no step is running", () => {
    expect(stepEnded(null, false)).toBe(false);
  });

  it("lets no step's own words draw the mark or the cross", () => {
    expect(cleanStepLabel("✕ Working: click (didn't work)")).toBe("Working: click");
    expect(cleanStepLabel("Working: click (didn’t work)")).toBe("Working: click");
  });

  it("draws the cross in place of the tick, not beside it", () => {
    const css = readFileSync(new URL("../src/renderer/src/style.css", import.meta.url), "utf8");
    const rule = /\.step\[data-ended="didnt-work"\]::before\s*\{([^}]*)\}/.exec(css);
    expect(rule?.[1]).toMatch(/content:\s*"✕"/);
  });
});

// ---------- on her real window, with her real brain behind it ----------

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

// A command the rules always ask about. It names a folder that does not exist, so it could
// change nothing even if it were ever let through.
const NEEDS_ASKING = { command: "touch /nonexistent-ai-chan-test/marker", why: "a trial" };

async function openWith(
  script: (text: string) => ScriptedCall[],
): Promise<{ companion: CompanionPage; toolResults: string[] }> {
  let toolResults: string[] = [];
  const companion = await openCompanionPage({
    // No speakers here: a reply that would be spoken is not.
    seed: async ({ config }) => {
      await config.update({ voice: { ...config.value.voice, speak: "never" } });
    },
    beforeLoad: ({ daemon }) => {
      toolResults = useScriptedLocalModel(daemon, script).toolResults;
    },
  });
  page = companion;
  return { companion, toolResults };
}

function type(companion: CompanionPage, words: string): void {
  // A click on her opens the box to type in.
  companion.click("stage");
  companion.fill("ask-input", words);
  companion.press("ask-input", "Enter");
}

/** Her events as the window was sent them. */
function eventsSent(companion: CompanionPage): BrainEvent[] {
  return companion.browserWindow.webContents.sent
    .filter((message) => message.channel === "brain:event")
    .map((message) => message.args[0] as BrainEvent);
}

/** The steps in the live trail: their words, the page's mark, and how they ended. */
function trail(
  companion: CompanionPage,
): { label: string; mark: string | null; ended: string | null }[] {
  return companion.queryAll("#trail li.step").map((item) => ({
    label: item.querySelector(".step-label")?.textContent ?? "",
    mark: item.querySelector(".step-answer")?.textContent ?? null,
    ended: item.getAttribute("data-ended"),
  }));
}

async function whenAsked(companion: CompanionPage): Promise<string> {
  await companion.until(
    () => eventsSent(companion).some((event) => event.type === "permission"),
    "her question to reach the window",
  );
  const asked = eventsSent(companion).find((event) => event.type === "permission");
  if (asked?.type !== "permission") throw new Error("no question was sent");
  return asked.request.id;
}

describe("her window: how each step really ended", () => {
  it(
    'marks a step whose tool did nothing "Didn\'t work", and leaves a step that worked alone',
    async () => {
      const { companion, toolResults } = await openWith(() => [
        { name: TOOLS.forget, params: { id: "no-such-memory" } },
        { name: TOOLS.calculate, params: { expression: "2 + 2" } },
      ]);
      type(companion, "forget no-such-memory, then add two and two");
      await companion.until(() => toolResults.length === 2, "both tools to run");
      await companion.daemon.getBrain()?.whenIdle();
      await companion.settle();

      expect(toolResults[0]).toBe("No memory has the id no-such-memory.");
      expect(toolResults[1]).toBe("2 + 2 = 4");
      expect(trail(companion)).toEqual([
        { label: "Forgetting that", mark: "Didn't work", ended: "didnt-work" },
        { label: "Working it out", mark: null, ended: null },
      ]);
      // Her brain sends each step's end straight after the step itself, as the gate judged it.
      expect(
        eventsSent(companion).filter(
          (event) => event.type === "activity" || event.type === "activity-ended",
        ),
      ).toEqual([
        { type: "activity", label: "Forgetting that" },
        { type: "activity-ended", ok: false },
        { type: "activity", label: "Working it out" },
        { type: "activity-ended", ok: true },
      ]);
      expect(companion.strayErrors).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "sends no end for a call that showed no step, as in a dry run",
    async () => {
      const { companion, toolResults } = await openWith(() => [
        { name: TOOLS.forget, params: { id: "no-such-memory" } },
      ]);
      // Nothing is opened for typing: the message goes straight to her brain as a dry run.
      companion.daemon.getBrain()?.send("forget no-such-memory", { dryRun: true });
      await companion.until(() => toolResults.length === 1, "the call to be simulated");
      await companion.daemon.getBrain()?.whenIdle();
      await companion.settle();

      expect(toolResults[0]).toMatch(/^\[DRY-RUN\]/);
      expect(
        eventsSent(companion).filter(
          (event) => event.type === "activity" || event.type === "activity-ended",
        ),
      ).toEqual([]);
      expect(trail(companion)).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    'marks a question he said no to through the daemon "You said no", not "Not answered"',
    async () => {
      const { companion, toolResults } = await openWith(() => [
        { name: TOOLS.runCommand, params: NEEDS_ASKING },
      ]);
      type(companion, "tidy up for me");
      const id = await whenAsked(companion);
      // Answered as a driver, the CLI or an attached window answers: not by a press in this one.
      const answer = companion.daemon.getRegisteredRpcHandler("permission.answer");
      if (!answer) throw new Error("no permission.answer handler");
      const context: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
      await answer({ id, decision: "deny" }, context);
      await companion.until(() => toolResults.length === 1, "the command to be refused");
      await companion.daemon.getBrain()?.whenIdle();
      await companion.settle();

      expect(toolResults[0]).toMatch(/^The user said no to this\./);
      expect(trail(companion)).toEqual([
        { label: "Run this command", mark: "You said no", ended: null },
      ]);
      expect(companion.strayErrors).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    'still marks a question nobody answered, because her reply was stopped, "Not answered"',
    async () => {
      const { companion, toolResults } = await openWith(() => [
        { name: TOOLS.runCommand, params: NEEDS_ASKING },
      ]);
      type(companion, "tidy up for me");
      await whenAsked(companion);
      companion.daemon.getBrain()?.interrupt();
      await companion.until(() => toolResults.length === 1, "the question to close");
      await companion.daemon.getBrain()?.whenIdle();
      await companion.settle();

      const resolved = eventsSent(companion).find((event) => event.type === "permission-resolved");
      expect(resolved).toEqual({
        type: "permission-resolved",
        id: expect.any(String),
        allowed: false,
      });
      expect(trail(companion)).toEqual([
        { label: "Run this command", mark: "Not answered", ended: null },
      ]);
    },
    testLimit(30_000),
  );
});

// ---------- her brain: an end that comes after its reply is over ----------

type ToolFunction = { handler(input: unknown): Promise<string> };

describe("her brain: the end of a tool left running when its reply ended", () => {
  let dir: string | null = null;
  let brain: Brain | null = null;
  afterEach(async () => {
    await brain?.dispose();
    brain = null;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it(
    "is not sent while a step of the next reply is running",
    async () => {
      dir = await mkdtemp(join(tmpdir(), "astra-step-ends-"));
      const events: BrainEvent[] = [];
      let onPrompt: (functions: Record<string, ToolFunction>) => Promise<void> | void = () =>
        undefined;
      const session = {
        prompt: async (
          _text: string,
          options: { functions: Record<string, ToolFunction>; onTextChunk(chunk: string): void },
        ): Promise<string> => {
          // A turn's script runs on its first prompt only; any later prompt just answers.
          const script = onPrompt;
          onPrompt = () => undefined;
          await script(options.functions);
          const reply = "[[neutral]] Done.";
          options.onTextChunk(reply);
          return reply;
        },
        decide: () => Promise.resolve({ claimed: { value: 0 } }),
      };
      // Everything else her brain asks of the engine is a no-op.
      const engine = new Proxy(
        { getHistory: () => [], session: () => Promise.resolve(session) } as Record<
          string,
          unknown
        >,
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
      const memory = new MemoryStore(join(dir, "memory.json"));
      // Each forgetting waits until the test lets it finish.
      const finish: ((found: boolean) => void)[] = [];
      vi.spyOn(memory, "forget").mockImplementation(
        () => new Promise<boolean>((resolve) => finish.push(resolve)),
      );
      brain = new Brain({
        config: new ConfigStore(join(dir, "config.json")),
        memory,
        environment,
        engine: engine as unknown as LocalEngine,
        historyFile: join(dir, "conversation.json"),
        emit: (event) => events.push(event),
      });
      const forget = (functions: Record<string, ToolFunction>): ToolFunction => {
        const tool = functions[TOOLS.forget];
        if (!tool) throw new Error("forget was not handed over");
        return tool;
      };

      // The first reply ends with its tool still running, as a model backend that stops on a
      // stopped reply without waiting for the tool would leave it.
      let leftRunning: Promise<string> | null = null;
      onPrompt = (functions) => {
        leftRunning = forget(functions).handler({ id: "no-such-memory" });
      };
      brain.send("forget no-such-memory");
      await brain.whenIdle();
      expect(finish).toHaveLength(1);

      // In the next reply a step is running when the old tool ends, having done nothing.
      onPrompt = async (functions) => {
        const running = forget(functions).handler({ id: "m-1" });
        await vi.waitFor(() => expect(finish).toHaveLength(2));
        finish[0]?.(false);
        expect(await leftRunning).toBe("No memory has the id no-such-memory.");
        finish[1]?.(true);
        expect(await running).toBe("Forgot m-1.");
      };
      brain.send("forget m-1");
      await brain.whenIdle();

      const lastStep = events.findLastIndex((event) => event.type === "activity");
      expect(events[lastStep]).toEqual({ type: "activity", label: "Forgetting that" });
      // Only the running step's own end follows it: the old tool's "did nothing" is not taken
      // for the new step's.
      expect(events.slice(lastStep).filter((event) => event.type === "activity-ended")).toEqual([
        { type: "activity-ended", ok: true },
      ]);
    },
    testLimit(20_000),
  );
});
