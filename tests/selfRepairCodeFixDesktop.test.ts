/**
 * Her code fixes at the PC (self-repair part 3, spec §5.8): the Repair log card's buttons reach
 * her daemon only from his Workbench window, always stating the PC's channel, and Restart now
 * relaunches the app only once the build passed.
 *
 * Main's handlers are driven through the Electron stand-in with a stand-in daemon call, so each
 * call it would make is on record. Apply and the refresh also run on the real Workbench page
 * (`helpers/rendererHarness.ts`): what the card drew is what main sends.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import {
  boundedShutdown,
  buildThenRelaunch,
  relaunchCleanly,
  SHUTDOWN_BOUND_MS,
} from "../src/main/codeFixRestart.ts";
import { createMissionControlIpc, type CodeFixMethod } from "../src/main/missionControlIpc.ts";
import type { CodeFixList, CodeFixView } from "../src/shared/repairEvents.ts";
import {
  electronBus,
  resetElectronBus,
  type StandInWebContents,
} from "./helpers/electronStandIn.ts";
import { readModuleTreeSync } from "./helpers/readModuleTree.ts";
import { openWorkbenchPage, type WorkbenchPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const PC = "pc_local_console";
const SHOWN = "1111111111111111111111111111111111111111111111111111111111111111";
const NEWER = "2222222222222222222222222222222222222222222222222222222222222222";
const UNAUTHORIZED = { ok: false, message: "Unauthorized caller." };

type DaemonCall = { method: CodeFixMethod; params: Record<string, unknown> };
type Answer = { ok: boolean; message: string };

const cleanups: (() => Promise<void>)[] = [];
let page: WorkbenchPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function readyFix(digest: string, over: Partial<CodeFixView> = {}): CodeFixView {
  return {
    id: "fix1abcd",
    state: "ready",
    summary: "Code fix for web search: ready after 1 try, waiting for your OK",
    tool: "web_search",
    frame: "src/core/tools/webSearch.ts:42",
    errorName: "TypeError",
    tries: [{ n: 1, result: "passed", stage: null, summary: null }],
    counted: 1,
    maxAttempts: 10,
    ready: {
      diff: "--- a/src/core/tools/webSearch.ts\n+++ b/src/core/tools/webSearch.ts\n",
      test: "// her test\n",
      note: "Error: TypeError\n\nIt was undefined.",
      checks: ["typecheck"],
      brain: "Qwen3 8B",
      swallowsError: false,
      digest,
    },
    ...over,
  };
}

const listOf = (jobs: CodeFixView[]): CodeFixList => ({ enabled: true, eligible: true, jobs });

/** Main's Mission Control handlers on a stand-in daemon; only `sender` is his Workbench window. */
async function handlers(opts: {
  answer?: (call: DaemonCall) => unknown;
  embedded?: boolean;
  relaunchApp?: () => void;
}): Promise<{
  calls: DaemonCall[];
  relaunched: () => number;
  invoke: (channel: string, from: "workbench" | "other", ...args: unknown[]) => Promise<Answer>;
}> {
  resetElectronBus();
  const dir = await mkdtemp(join(tmpdir(), "astra-code-fix-desktop-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const workbench = { id: 501 } as StandInWebContents;
  const other = { id: 502 } as StandInWebContents;
  const calls: DaemonCall[] = [];
  let relaunches = 0;
  createMissionControlIpc({
    appOrigin: "app://astra-navi",
    config: new ConfigStore(join(dir, "config.json")),
    dataDir: () => dir,
    workspaceDir: dir,
    board: () => null,
    approvalDesk: () => null,
    memoryStore: () => null,
    episodic: () => null,
    orders: () => null,
    skills: () => null,
    traces: new TraceKeeper(5),
    recall: () => null,
    brain: () => null,
    // The stand-in's window contents, not Electron's own type.
    isAuthorizedSender: (event) => (event.sender as unknown) === workbench,
    codeFixCall: async (method, params) => {
      calls.push({ method, params });
      return opts.answer?.({ method, params });
    },
    daemonEmbedded: () => opts.embedded ?? true,
    relaunchApp: () => {
      relaunches += 1;
      opts.relaunchApp?.();
    },
  }).registerIpc();
  return {
    calls,
    relaunched: () => relaunches,
    invoke: async (channel, from, ...args) => {
      const handler = electronBus().invokeHandlers.get(channel);
      if (!handler) throw new Error(`no handler for ${channel}`);
      return (await handler(
        { sender: from === "workbench" ? workbench : other },
        ...args,
      )) as Answer;
    },
  };
}

const CHANNELS: [string, unknown[]][] = [
  ["mc:code-fix-apply", [{ jobId: "fix1abcd", digest: SHOWN }]],
  ["mc:code-fix-undo", [{ jobId: "fix1abcd" }]],
  ["mc:code-fix-discard", [{ jobId: "fix1abcd" }]],
  ["mc:code-fix-stop", [{ jobId: "fix1abcd" }]],
  ["mc:code-fix-try-again", [{ jobId: "fix1abcd" }]],
  ["mc:code-fix-restart", []],
];

describe("the card's code-fix buttons in main", () => {
  it("mc:code-fix-apply from another sender is refused before any daemon call", async () => {
    const main = await handlers({ answer: () => ({ ok: true, output: "" }) });
    for (const [channel, args] of CHANNELS) {
      expect(await main.invoke(channel, "other", ...args)).toEqual(UNAUTHORIZED);
    }
    expect(main.calls).toEqual([]);
    expect(main.relaunched()).toBe(0);
  });

  it("each button names its job and the PC's channel; one with no job id is refused unsent", async () => {
    const main = await handlers({
      answer: ({ method }) =>
        method === "repair.codeFix.undo" ? { kind: "undone", commit: "c0ffee" } : { ok: true },
    });
    expect(await main.invoke("mc:code-fix-undo", "workbench", { jobId: "fix1abcd" })).toEqual({
      ok: true,
      message: "Undone. That takes effect at her next start.",
    });
    expect(await main.invoke("mc:code-fix-discard", "workbench", { jobId: "fix1abcd" })).toEqual({
      ok: true,
      message: "Discarded her fix.",
    });
    expect(await main.invoke("mc:code-fix-stop", "workbench", { jobId: "fix1abcd" })).toEqual({
      ok: true,
      message: "Stopped her work on that fix.",
    });
    expect(await main.invoke("mc:code-fix-try-again", "workbench", { jobId: "fix1abcd" })).toEqual({
      ok: true,
      message: "She will try again while you're away.",
    });
    expect(main.calls).toEqual([
      { method: "repair.codeFix.undo", params: { jobId: "fix1abcd", channel: PC } },
      { method: "repair.codeFix.discard", params: { jobId: "fix1abcd", channel: PC } },
      { method: "repair.codeFix.stop", params: { jobId: "fix1abcd", channel: PC } },
      { method: "repair.codeFix.tryAgain", params: { jobId: "fix1abcd", channel: PC } },
    ]);

    for (const bad of [undefined, {}, { jobId: "" }, { jobId: 7 }, "fix1abcd"]) {
      expect((await main.invoke("mc:code-fix-undo", "workbench", bad)).ok).toBe(false);
    }
    expect((await main.invoke("mc:code-fix-apply", "workbench", { jobId: "fix1abcd" })).ok).toBe(
      false,
    );
    expect(main.calls).toHaveLength(4);
  });

  it("Discard, Stop and Try again on a job in no state for them say nothing changed (T12-292)", async () => {
    let next: unknown = { ok: false };
    const main = await handlers({ answer: () => next });
    for (const channel of ["mc:code-fix-discard", "mc:code-fix-stop", "mc:code-fix-try-again"]) {
      expect(await main.invoke(channel, "workbench", { jobId: "fix1abcd" }), channel).toEqual({
        ok: false,
        message:
          "Nothing changed: that fix had already moved on. The Repair log shows how it stands.",
      });
    }
    next = { kind: "who knows" };
    expect((await main.invoke("mc:code-fix-discard", "workbench", { jobId: "fix1abcd" })).ok).toBe(
      false,
    );
  });

  it("a Discard that finds her fix already in his folder says so, and that Undo takes it out (close round)", async () => {
    const main = await handlers({ answer: () => ({ ok: false, applied: true }) });
    expect(await main.invoke("mc:code-fix-discard", "workbench", { jobId: "fix1abcd" })).toEqual({
      ok: false,
      message:
        "Her fix was already in your folder, so there was nothing to discard. It shows as applied now: Undo takes it out.",
    });
  });

  it("a refusal comes back as her sentence, whether her daemon returns it or throws it", async () => {
    const refused =
      "Your folder has a change in src/core/x.ts that isn't committed, so she won't apply it.";
    const remade =
      "Your folder has moved on since she made this fix, so she will make it again on what is there now and ask you again.";
    const thrown = "Self-repair is turned off in settings.";
    let next: () => unknown = () => ({ kind: "refused", reason: refused });
    const main = await handlers({ answer: () => next() });
    const apply = (): Promise<Answer> =>
      main.invoke("mc:code-fix-apply", "workbench", { jobId: "fix1abcd", digest: SHOWN });

    expect(await apply()).toEqual({ ok: false, message: refused });
    next = () => ({ kind: "remake", reason: remade });
    expect(await apply()).toEqual({ ok: false, message: remade });
    next = () => {
      throw new Error(thrown);
    };
    expect(await apply()).toEqual({ ok: false, message: thrown });
    next = () => ({
      kind: "applied",
      commit: "c0ffee",
      branch: "astra/fix-fix1abcd",
      detachedHead: true,
    });
    expect(await apply()).toEqual({
      ok: true,
      message: "Applied. It takes effect at her next start.",
    });
    next = () => ({ kind: "who knows" });
    expect((await apply()).ok).toBe(false);
  });

  it("Restart now builds first, at the PC, and relaunches only once it passed; attached, it does not", async () => {
    let built = { ok: false, output: "src/main/index.ts(12,3): error TS2304" };
    const main = await handlers({ answer: () => built });
    // What broke goes to her log, not to the test's output (T12-294).
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => logged.mockRestore());
    const failed = await main.invoke("mc:code-fix-restart", "workbench");
    expect(logged).toHaveBeenCalledWith(
      "[self-repair] the build before Restart now failed:",
      "src/main/index.ts(12,3): error TS2304",
    );
    expect(failed.ok).toBe(false);
    expect(failed.message).toMatch(/build failed/i);
    expect(main.relaunched()).toBe(0);
    expect(main.calls).toEqual([{ method: "repair.codeFix.build", params: { channel: PC } }]);

    built = { ok: true, output: "built in 41s" };
    expect((await main.invoke("mc:code-fix-restart", "workbench")).ok).toBe(true);
    expect(main.relaunched()).toBe(1);

    const attached = await handlers({ answer: () => ({ ok: true, output: "" }), embedded: false });
    const refused = await attached.invoke("mc:code-fix-restart", "workbench");
    expect(refused.ok).toBe(false);
    expect(attached.calls).toEqual([]);
    expect(attached.relaunched()).toBe(0);
  });

  it("Restart now quits the app cleanly: the quitting flag, then relaunch() and quit(), never exit() (R56)", async () => {
    // exit() would skip will-quit's shutDown(): her daemon, its llama-server and sidecars would
    // be left running and unflushed writes lost.
    const relaunch = vi.spyOn(app, "relaunch");
    const quit = vi.spyOn(app, "quit");
    const exit = vi.spyOn(app, "exit");
    cleanups.push(async () => {
      for (const spy of [relaunch, quit, exit]) spy.mockRestore();
    });
    const markQuitting = vi.fn();
    let built = { ok: false, output: "error TS2304" };
    const main = await handlers({
      answer: () => built,
      relaunchApp: () => relaunchCleanly(markQuitting),
    });
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect((await main.invoke("mc:code-fix-restart", "workbench")).ok).toBe(false);
    logged.mockRestore();
    expect([markQuitting, relaunch, quit, exit].map((spy) => spy.mock.calls.length)).toEqual([
      0, 0, 0, 0,
    ]);

    built = { ok: true, output: "" };
    expect((await main.invoke("mc:code-fix-restart", "workbench")).ok).toBe(true);
    expect(markQuitting).toHaveBeenCalledTimes(1);
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    const [flagged] = markQuitting.mock.invocationCallOrder;
    const [relaunched] = relaunch.mock.invocationCallOrder;
    const [quitAt] = quit.mock.invocationCallOrder;
    expect(flagged).toBeLessThan(relaunched ?? 0);
    expect(relaunched).toBeLessThan(quitAt ?? 0);
    expect(electronBus().app.relaunched).toBe(1);
  });

  it("main wires Restart now and the safe-mode restart to the clean quit (never app.exit(0))", () => {
    const src = readFileSync(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
    expect(src).toMatch(
      /relaunchApp: \(\) =>\s+relaunchCleanly\(\(\) => \{\s+quitting = true;\s+\}\),/,
    );
    const safeMode = src.slice(src.indexOf("async function restartInSafeMode"));
    const body = safeMode.slice(0, safeMode.indexOf("\n}\n"));
    expect(body).toMatch(/relaunchCleanly\(\(\) => \{\s+quitting = true;\s+\}\);/);
    expect(body).not.toContain("app.exit(0)");
  });
});

describe("the quit's shutdown has a deadline (T12-306)", () => {
  it("a shutdown that hangs lets the quit go on after 20 s; one that ends, or fails, at once", async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => {
      vi.useRealTimers();
      logged.mockRestore();
    });
    expect(SHUTDOWN_BOUND_MS).toBe(20_000);
    let quit = false;
    void boundedShutdown(() => new Promise<void>(() => undefined)).then(() => {
      quit = true;
    });
    await vi.advanceTimersByTimeAsync(SHUTDOWN_BOUND_MS - 1);
    expect(quit).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(quit).toBe(true);
    expect(logged).toHaveBeenCalledWith("[shutdown] still not done after 20 s; quitting anyway.");

    // Ended, or failed, before the bound: the quit goes on then, and no timer is left behind.
    await expect(boundedShutdown(() => Promise.resolve())).resolves.toBeUndefined();
    await expect(boundedShutdown(() => Promise.reject(new Error("x")))).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("main's will-quit waits for shutDown only through the bound; the locked-encryption quit keeps its own", () => {
    const src = readModuleTreeSync(join(import.meta.dirname, ".."), "src/main/index.ts");
    expect(src).toMatch(/void boundedShutdown\(shutDown\)\.finally\(\(\) => app\.quit\(\)\);/);
    expect(src).not.toMatch(/void shutDown\(\)\.finally\(/);
    expect(src).toMatch(
      /shutDown\(\)\.catch\(\(\) => undefined\),\s+new Promise<void>\(\(resolve\) => setTimeout\(resolve, 1_500\)\)/,
    );
  });
});

describe("buildThenRelaunch", () => {
  it("buildThenRelaunch never relaunches on a failed build and says so", async () => {
    const relaunch = vi.fn();
    const logged = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cleanups.push(async () => logged.mockRestore());
    const failed = await buildThenRelaunch({
      build: async () => ({ ok: false, output: "error TS2304: Cannot find name 'x'." }),
      relaunch,
    });
    expect(failed.ok).toBe(false);
    expect(failed.message).toMatch(/build failed/i);
    expect(failed.message).toMatch(/Undo/);
    expect(relaunch).not.toHaveBeenCalled();
    // What broke goes to her log, not to the card.
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("build"),
      "error TS2304: Cannot find name 'x'.",
    );
    expect(failed.message).not.toContain("TS2304");

    // A build her daemon refused is a failed build too, in its own words.
    const refused = await buildThenRelaunch({
      build: async () => {
        throw new Error("A build is already running.");
      },
      relaunch,
    });
    expect(refused).toEqual({
      ok: false,
      message: "A build is already running. She wasn't restarted.",
    });
    expect(relaunch).not.toHaveBeenCalled();

    const passed = await buildThenRelaunch({
      build: async () => ({ ok: true, output: "" }),
      relaunch,
    });
    expect(passed.ok).toBe(true);
    expect(relaunch).toHaveBeenCalledTimes(1);
  });
});

describe("the card's code fixes on the Workbench page", () => {
  /** The Workbench page on a stand-in code-fix daemon whose list the test changes. */
  async function openWithFixes(state: { jobs: CodeFixView[] }): Promise<DaemonCall[]> {
    const calls: DaemonCall[] = [];
    page = await openWorkbenchPage({
      deps: () => ({
        repairList: async () => ({ jobs: [], enabled: true, safeMode: false, maxAttempts: 10 }),
        codeFixCall: async (method, params) => {
          calls.push({ method, params });
          if (method === "repair.codeFix.list") return listOf(state.jobs);
          if (method === "repair.codeFix.apply") {
            return {
              kind: "applied",
              commit: "c0ffee",
              branch: "astra/fix-fix1abcd",
              detachedHead: false,
            };
          }
          throw new Error(`unexpected ${method}`);
        },
        daemonEmbedded: () => true,
        relaunchApp: () => undefined,
      }),
    });
    return calls;
  }

  const row = (): ReturnType<WorkbenchPage["queryAll"]>[number] | undefined =>
    page?.queryAll("#panel-missions .step-item[data-fix-id='fix1abcd']")[0];

  it("apply forwards the shown digest and pc_local_console", async () => {
    const state = { jobs: [readyFix(SHOWN)] };
    const calls = await openWithFixes(state);
    const shown = row();
    if (!shown || !page) throw new Error("the card drew no code fix");
    expect(page.text(shown)).toContain("waiting for your OK");
    // It counts as a question, and reading the page again leaves its buttons where they are.
    expect(page.text("wb-questions")).toBe("1");
    page.click("wb-refresh");
    await page.settle();
    expect(row() === shown, "the same row").toBe(true);

    // Her log moved on after the card was drawn: Apply still sends what he saw.
    state.jobs = [readyFix(NEWER)];
    const before = calls.length;
    page.click(page.button("Apply", shown));
    await page.settle();
    expect(calls[before]).toEqual({
      method: "repair.codeFix.apply",
      params: { jobId: "fix1abcd", digest: SHOWN, channel: PC },
    });
    expect(page.status()).toBe("Applied. It takes effect at her next start.");
    expect(page.calls("mc:code-fix-apply")).toHaveLength(1);
  });

  it("a code_fix repair:changed reads her code-fix list again and redraws its rows", async () => {
    const state = {
      jobs: [
        readyFix(SHOWN, {
          state: "working",
          summary: "Code fix for web search: working on try 1",
          tries: [{ n: 1, result: null, stage: null, summary: null }],
        }),
      ],
    };
    const calls = await openWithFixes(state);
    if (!page) throw new Error("no page");
    const shown = row();
    expect(shown && page.text(shown)).toContain("working on try 1");
    const lists = calls.filter((c) => c.method === "repair.codeFix.list").length;

    state.jobs = [readyFix(SHOWN)];
    page.controller.repairsChanged();
    await page.settle();
    expect(calls.filter((c) => c.method === "repair.codeFix.list").length).toBeGreaterThan(lists);
    const redrawn = row();
    expect(redrawn && page.text(redrawn)).toContain("waiting for your OK");
    expect(redrawn && page.button("Apply", redrawn)).toBeTruthy();
  });
});
