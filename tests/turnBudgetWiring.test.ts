/**
 * A turn's time budget is opt-in: a daemon built without `turnBudgets` gives its brain none,
 * and only the real app and the CLI's serving daemon pass `DEFAULT_TURN_BUDGETS`. The CLI's
 * one-shot daemon passes none: it ends with its one reply, so "carry on" could never be
 * taken up, and a job in the background would end with it.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOLS } from "../src/core/permissions.ts";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { BUDGET_DECLINE_RESULT } from "../src/core/turnBudget.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const ROOT = process.cwd();
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

/** A stand-in local model that calls the calculator three times, then answers. */
class ThreeSumsSession implements ChatSessionLike {
  private history: ChatHistoryItem[];
  readonly results: string[];
  private readonly afterFirst: () => void;
  constructor(results: string[], systemPrompt: string, afterFirst: () => void = () => undefined) {
    this.results = results;
    this.history = [{ type: "system", text: systemPrompt }];
    this.afterFirst = afterFirst;
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    const calculate = options?.functions?.[TOOLS.calculate];
    if (calculate) {
      for (let i = 0; i < 3; i += 1) {
        this.results.push(String(await calculate.handler({ expression: `2 + ${i}` })));
        if (i === 0) this.afterFirst();
      }
    }
    const reply = "[[neutral]] Four, Captain.";
    options?.onTextChunk?.(reply);
    this.history.push({ type: "user", text }, { type: "model", response: [reply] });
    return reply;
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

describe("turn budgets are opt-in at the daemon", () => {
  it("a daemon built without turnBudgets gives its brain none", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-budget-wiring-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const results: string[] = [];
    // After the first call the clock a budget would read leaps a million seconds ahead, and no
    // real time passes: a budget the daemon gave its brain by default would decline the rest.
    // Production code gets no hook for this; the test moves the clock every budget defaults to.
    const realNow = performance.now.bind(performance);
    let leap = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + leap);
    cleanups.push(async () => clock.mockRestore());
    const engine = daemon.getEngine() as unknown as {
      nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
      isDownloaded: () => Promise<boolean>;
      hasLocalModelSync: () => boolean;
    };
    engine.nativeLocalSession = (systemPrompt) =>
      Promise.resolve(
        new ThreeSumsSession(results, systemPrompt, () => {
          leap = 1e9;
        }),
      );
    engine.isDownloaded = () => Promise.resolve(true);
    engine.hasLocalModelSync = () => true;
    const brain = daemon.getBrain();
    if (!brain) throw new Error("no brain");

    brain.send("Add it up three times.", { spoken: true });
    await brain.whenIdle();
    clock.mockRestore();

    expect(leap).toBe(1e9);
    expect(results).toHaveLength(3);
    for (const result of results) expect(result).not.toContain(BUDGET_DECLINE_RESULT);
    const traces = daemon.traces.list();
    expect(traces.length).toBeGreaterThan(0);
    for (const trace of traces) expect(trace).not.toHaveProperty("budget");
    expect(traces[0]?.calls.filter((call) => call.outcome === "done")).toHaveLength(3);
  });
});

/** The text of the one `new AstraDaemon({...})` call that opens as `opening` says. */
function callAt(file: string, opening: RegExp): string {
  const src = readFileSync(join(ROOT, file), "utf8");
  const start = src.search(opening);
  if (start < 0) throw new Error(`${file} has no ${String(opening)}`);
  let depth = 0;
  for (let i = src.indexOf("(", start); i < src.length; i += 1) {
    if (src[i] === "(") depth += 1;
    if (src[i] === ")") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${file}: unbalanced call at ${String(opening)}`);
}

describe("which production sites pass DEFAULT_TURN_BUDGETS", () => {
  it("the app's embedded daemon", () => {
    const call = callAt("src/main/index.ts", /new AstraDaemon\(\{\s*appRoot/);
    expect(call).toMatch(/turnBudgets:\s*DEFAULT_TURN_BUDGETS/);
    expect(readFileSync(join(ROOT, "src/main/index.ts"), "utf8")).toMatch(
      /import \{[^}]*\bDEFAULT_TURN_BUDGETS\b[^}]*\} from "\.\.\/core\/turnBudget\.ts"/,
    );
  });

  it("not the CLI's one-shot daemon", () => {
    const call = callAt("src/cli/index/helpers.ts", /new AstraDaemon\(\{\s*startIpcServer: false/);
    expect(call).toMatch(/skipBackgroundTimers: true/);
    expect(call).not.toMatch(/turnBudgets/);
  });

  it("no other daemon in the CLI or the app", () => {
    const sites = (file: string): number => {
      const siblingDir = join(ROOT, file.replace(/\.ts$/, ""));
      const files = [
        file,
        ...(existsSync(siblingDir)
          ? readdirSync(siblingDir)
              .filter((name) => name.endsWith(".ts"))
              .map((name) => `${file.replace(/\.ts$/, "")}/${name}`)
          : []),
      ];
      return files.reduce(
        (sum, rel) =>
          sum + (readFileSync(join(ROOT, rel), "utf8").match(/turnBudgets:\s*DEFAULT_TURN_BUDGETS/g)?.length ?? 0),
        0,
      );
    };
    expect(sites("src/cli/index.ts")).toBe(1);
    expect(sites("src/main/index.ts")).toBe(1);
  });

  it("the CLI's serving daemon", () => {
    const call = callAt("src/cli/index.ts", /new AstraDaemon\(\{\s*serveIpcWhileLocked/);
    expect(call).toMatch(/turnBudgets:\s*DEFAULT_TURN_BUDGETS/);
    expect(readFileSync(join(ROOT, "src/cli/index.ts"), "utf8")).toMatch(
      /import \{[^}]*\bDEFAULT_TURN_BUDGETS\b[^}]*\} from "\.\.\/core\/turnBudget\.ts"/,
    );
  });
});
