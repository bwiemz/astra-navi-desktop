/**
 * G23 (T1): while her built-in engine stands in for her brain's server, every surface names the
 * engine that is answering: `astra status`, `astra repairs`, the settings page's engine line and
 * Mission Control's Repair log card, whose Retry sends her replies back to the server. None of
 * them shows a path. The card's Retry also runs on the real Workbench page.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { ManagedLlamaServerStatus } from "../src/core/llamaServerBackend.ts";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import { REPAIR_GLANCE_MS, REPAIR_RETRY_DEADLINE_MS } from "../src/core/selfRepair/deadline.ts";
import { engineHoldLine } from "../src/core/selfRepair/report.ts";
import type { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import {
  BRAIN_RETRY_FAILED,
  BRAIN_RETRY_LATE,
  readRepairList,
  repairLogView,
} from "../src/main/missionControlIpc.ts";
import { registerCloudCascadeIpc } from "../src/main/settingsHandlers/cloudCascadeIpc.ts";
import { BRAIN_RETRY_WAITING, type RepairLogView } from "../src/shared/repairEvents.ts";
import { electronBus, resetElectronBus } from "./helpers/electronStandIn.ts";
import { openWorkbenchPage, type WorkbenchPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const SINCE = new Date(2026, 11, 14, 14, 5).getTime();
const NOW = new Date(2026, 11, 14, 15, 0).getTime();
const LINE = "Using her built-in engine: her brain's server wouldn't start (since 14:05).";
const SERVER_PATH = "/usr/local/lib/ollama/llama-server";
const RETRY_LINE = "To try her brain's server again: astra repair retry brain";

const cleanups: (() => Promise<void> | void)[] = [];
let page: WorkbenchPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A happy-dom document for the renderer modules, put back as it was afterwards. */
function newDocument(): Window {
  const win = new Window({ url: "http://127.0.0.1/" });
  const g = globalThis as Record<string, unknown>;
  const saved = (["window", "document", "Event"] as const).map((key) => ({
    key,
    had: Object.hasOwn(g, key),
    value: g[key],
  }));
  g["window"] = win;
  g["document"] = win.document;
  g["Event"] = win.Event;
  cleanups.push(async () => {
    for (const { key, had, value } of saved) {
      if (had) g[key] = value;
      else Reflect.deleteProperty(g, key);
    }
    await win.happyDOM.close();
  });
  return win;
}

const listed = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  jobs: [],
  enabled: true,
  safeMode: false,
  maxAttempts: 10,
  ...extra,
});

describe("the hold's line", () => {
  it("names the built-in engine and when it began, and no path", () => {
    expect(engineHoldLine(SINCE)).toBe(LINE);
  });
});

describe("astra status and astra repairs", () => {
  function cli(answers: Record<string, unknown>) {
    const client = {
      connect: async () => undefined,
      close: async () => undefined,
      call: async (method: string) => answers[method] ?? { ok: true },
    } as unknown as DaemonIpcClient;
    return async (args: string[]): Promise<string> => {
      let out = "";
      await runCli(args, {
        stdout: { write: (s: string) => void (out += s) },
        stderr: { write: () => undefined },
        createClient: () => client,
        now: () => NOW,
      });
      return out;
    };
  }
  const status = (localEngine: unknown): Record<string, unknown> => ({
    brain: { label: "Small" },
    activeTasks: 0,
    memoryCount: 0,
    localEngine,
  });

  it("status names the server when it answers, with no stand-in line", async () => {
    const out = await cli({ status: status({ answering: "llama-server", standingIn: false }) })([
      "status",
    ]);
    expect(out).toContain('brain="Small" engine=llama-server activeTasks=0');
    expect(out).not.toContain("built-in");
  });

  it("status names the built-in engine standing in, and how to try the server again", async () => {
    const out = await cli({ status: status({ answering: "built-in", standingIn: true }) })([
      "status",
    ]);
    expect(out).toContain("engine=built-in");
    expect(out).toContain(
      `Her built-in engine is answering in place of her brain's server, which wouldn't start. ${RETRY_LINE}\n`,
    );
    expect(out).not.toContain("engine=llama-server");
  });

  it("status names no engine when her replies come from a server of his choosing", async () => {
    const out = await cli({ status: status(null) })(["status"]);
    expect(out).not.toContain("engine=");
  });

  it("repairs shows the hold's line and how to try the server again; none without a hold", async () => {
    const held = await cli({ "repair.list": listed({ engineHold: { since: SINCE } }) })([
      "repairs",
    ]);
    expect(held).toContain(`${LINE} ${RETRY_LINE}\n`);
    const free = await cli({ "repair.list": listed() })(["repairs"]);
    expect(free).not.toContain("built-in engine");
  });
});

describe("the Repair log card", () => {
  const CARD_PATH = "../src/renderer/src/mission-control/repairs.ts";
  type Render = (
    container: unknown,
    view: RepairLogView | undefined,
    actions?: { onRetryBrainServer?(): void },
  ) => void;
  const render = async (): Promise<Render> =>
    ((await import(CARD_PATH)) as { renderRepairLog: Render }).renderRepairLog;

  it("main keeps only when the hold began, and words it with the shared line", () => {
    const list = readRepairList(listed({ engineHold: { since: SINCE, binaryPath: SERVER_PATH } }));
    expect(list?.engineHold).toEqual({ since: SINCE });
    const view = list === null ? undefined : repairLogView(list, NOW);
    expect(view?.engineHold).toEqual({ line: LINE });
    expect(JSON.stringify(view)).not.toContain(SERVER_PATH);
  });

  it.each([
    ["a time that is not a number", { since: "14:05" }],
    ["no time", {}],
    ["not an object", "held"],
    ["null", null],
  ])("main leaves out a hold with %s", (_name, engineHold) => {
    const list = readRepairList(listed({ engineHold }));
    expect(list).not.toBeNull();
    expect(list).not.toHaveProperty("engineHold");
    expect(list === null ? null : repairLogView(list, NOW)).not.toHaveProperty("engineHold");
  });

  it("shows the line with one Retry, which sends once and then waits for the card's redraw", async () => {
    const win = newDocument();
    const container = win.document.createElement("div");
    const retried = vi.fn();
    (await render())(
      container,
      { enabled: true, safeMode: false, jobs: [], older: 0, engineHold: { line: LINE } },
      { onRetryBrainServer: retried },
    );
    const notice = container.querySelector("article.card [data-notice='engine-hold']");
    expect(notice?.textContent).toContain(LINE);
    const buttons = container.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    const retry = buttons[0] as unknown as {
      textContent: string;
      disabled: boolean;
      click(): void;
      addEventListener(t: "click", l: (e: object) => void, o: { capture: true }): void;
      removeEventListener(t: "click", l: (e: object) => void, o: { capture: true }): void;
    };
    expect(retry.textContent).toBe("Retry her server");
    // A click no hand made is ignored (close round 2, R65).
    retry.click();
    expect(retried).not.toHaveBeenCalled();
    expect(retry.disabled).toBe(false);
    // His own press: happy-dom has no isTrusted, so it is marked as Chromium marks a real one.
    const mark = (event: object): void => {
      Object.defineProperty(event, "isTrusted", { value: true });
    };
    retry.addEventListener("click", mark, { capture: true });
    retry.click();
    retry.click();
    retry.removeEventListener("click", mark, { capture: true });
    expect(retried).toHaveBeenCalledTimes(1);
    expect(retry.disabled).toBe(true);
  });

  it("shows the line alone on a page that cannot send Retry, and nothing with no hold", async () => {
    const win = newDocument();
    const container = win.document.createElement("div");
    const draw = await render();
    draw(container, {
      enabled: true,
      safeMode: false,
      jobs: [],
      older: 0,
      engineHold: { line: LINE },
    });
    expect(container.textContent).toContain(LINE);
    expect(container.querySelectorAll("button")).toHaveLength(0);
    draw(
      container,
      { enabled: true, safeMode: false, jobs: [], older: 0 },
      { onRetryBrainServer: vi.fn() },
    );
    expect(container.querySelector("[data-notice='engine-hold']")).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("Retry on the Workbench page", () => {
  it("a refused Retry says so in fixed words; the next one sends her replies back and the notice goes", async () => {
    const state = { held: true, fail: true, retries: 0 };
    page = await openWorkbenchPage({
      deps: () => ({
        repairList: async () => listed(state.held ? { engineHold: { since: SINCE } } : {}),
        retryBrainRepair: async () => {
          state.retries += 1;
          if (state.fail) throw new Error(`EACCES: permission denied, unlink '${SERVER_PATH}'`);
          state.held = false;
          return { ok: true };
        },
      }),
    });
    const retryButton = (): unknown =>
      page?.queryAll("#panel-missions [data-notice='engine-hold'] button")[0];
    const notice = (): string => {
      const shown = page?.queryAll("#panel-missions [data-notice='engine-hold']")[0];
      return shown === undefined ? "" : (page?.text(shown) ?? "");
    };
    expect(notice()).toContain(LINE);

    page.click(retryButton() as never);
    await page.settle();
    expect(state.retries).toBe(1);
    expect(page.status()).toBe(BRAIN_RETRY_FAILED);
    expect(page.status()).not.toContain(SERVER_PATH);
    // Drawn again with the hold still on: a fresh Retry he can press.
    expect(notice()).toContain(LINE);

    state.fail = false;
    page.click(retryButton() as never);
    await page.settle();
    expect(state.retries).toBe(2);
    expect(page.status()).toBe("Trying her brain's server again.");
    expect(notice()).toBe("");
    expect(page.calls("mc:brain-server-retry")).toHaveLength(2);
  });

  it("says it is still asking until her daemon answers, and that it is not known once it does not by the deadline", async () => {
    const clock = new FakeRepairClock(NOW);
    const answer: { done?: () => void } = {};
    let retries = 0;
    page = await openWorkbenchPage({
      deps: () => ({
        repairList: async () => listed({ engineHold: { since: SINCE } }),
        retryBrainRepair: () => {
          retries += 1;
          // The first never answers; the second answers when the test says.
          return new Promise<unknown>((resolve) => {
            if (retries > 1) answer.done = () => resolve({ ok: true });
          });
        },
        repairClock: clock,
      }),
    });
    const retryButton = (): unknown =>
      page?.queryAll("#panel-missions [data-notice='engine-hold'] button")[0];
    const notice = (): string => {
      const shown = page?.queryAll("#panel-missions [data-notice='engine-hold']")[0];
      return shown === undefined ? "" : (page?.text(shown) ?? "");
    };
    /** Until main has the Retry: its deadline is then on the clock. */
    const reached = async (n: number): Promise<void> => {
      for (let turn = 0; retries < n; turn += 1) {
        if (turn > 1_000) throw new Error("the Retry never reached main");
        await new Promise<void>((done) => setImmediate(done));
      }
    };

    page.click(retryButton() as never);
    await reached(1);
    expect(page.status()).toBe(BRAIN_RETRY_WAITING);
    await clock.advance(REPAIR_RETRY_DEADLINE_MS - 1);
    expect(page.status()).toBe(BRAIN_RETRY_WAITING);
    await clock.advance(1);
    await page.settle();
    expect(page.status()).toBe(BRAIN_RETRY_LATE);
    expect(clock.pendingSleeps()).toBe(0);
    // Drawn again with the hold still on: a fresh Retry he can press.
    expect(notice()).toContain(LINE);

    page.click(retryButton() as never);
    await reached(2);
    await clock.advance(1_000);
    expect(page.status()).toBe(BRAIN_RETRY_WAITING);
    answer.done?.();
    await page.settle();
    expect(page.status()).toBe("Trying her brain's server again.");
    expect(clock.pendingSleeps()).toBe(0);
  });
});

describe("the settings page's engine line", () => {
  async function managedStatus(
    hold: () => Promise<{ since: number } | null>,
    clock?: FakeRepairClock,
  ): Promise<ManagedLlamaServerStatus> {
    const dir = await mkdtemp(join(tmpdir(), "astra-g23-settings-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    resetElectronBus();
    registerCloudCascadeIpc({
      config: new ConfigStore(join(dir, "config.json")),
      assertSettingsWindow: () => undefined,
      assertDataUnlocked: () => undefined,
      isDataLocked: () => false,
      settingsView: () => ({}) as never,
      engine: () => null,
      chooseBrain: () => undefined,
      builtInEngineHold: hold,
      ...(clock === undefined ? {} : { repairClock: clock }),
      sendDownloadProgress: () => undefined,
      sendCustomBrainDownloadProgress: () => undefined,
      rebuildTrayMenu: () => undefined,
    } as Parameters<typeof registerCloudCascadeIpc>[0]);
    const handler = electronBus().invokeHandlers.get("settings:managed-llama-status");
    if (!handler) throw new Error("no settings:managed-llama-status handler");
    return (await handler({ sender: {} as never })) as ManagedLlamaServerStatus;
  }

  it("main adds the hold's line while the built-in engine stands in, and none otherwise", async () => {
    expect((await managedStatus(async () => ({ since: SINCE }))).standIn).toEqual({ line: LINE });
    expect(await managedStatus(async () => null)).not.toHaveProperty("standIn");
    // A repair log that cannot be read leaves the line as it was.
    expect(
      await managedStatus(async () => {
        throw new Error("no daemon");
      }),
    ).not.toHaveProperty("standIn");
  });

  it("a repair log that never answers holds the status up only for a glance, and leaves the line out", async () => {
    const clock = new FakeRepairClock(NOW);
    let settled = false;
    let asked: () => void = () => undefined;
    const holdAsked = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const status = managedStatus(() => {
      asked();
      return new Promise(() => undefined);
    }, clock).then((shown) => {
      settled = true;
      return shown;
    });
    // Waited on as it happens, not for a count of turns, which a loaded run can outlast: the
    // deadline's sleep is set in the same synchronous run that asks for the hold.
    await holdAsked;
    expect(clock.pendingSleeps()).toBe(1);
    await clock.advance(REPAIR_GLANCE_MS - 1);
    expect(settled).toBe(false);
    await clock.advance(1);
    expect(await status).not.toHaveProperty("standIn");
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("the panel names the built-in engine standing in, ahead of any server state", async () => {
    const win = newDocument();
    const root = win.document.createElement("div");
    win.document.body.append(root);
    const mod = (await import("../src/renderer/src/settings/cloudCascadePanel.ts" as string)) as {
      mountCloudCascadePanel(
        root: unknown,
        bridge: unknown,
        opts: Record<string, unknown>,
      ): { refresh(): Promise<void>; unmount(): void };
    };
    const status = {
      enabled: true,
      running: false,
      available: false,
      host: "127.0.0.1",
      port: null,
      endpoint: null,
      binaryPath: SERVER_PATH,
      modelPath: "",
      modelId: "",
      mmprojPath: null,
      unifiedVisionActive: false,
      estimatedCudaContextSavedMb: 0,
      gpuLayers: "99",
      mtpEnabled: false,
      cpuMoeLayers: null,
      lastError: "spawn failed",
      standIn: { line: LINE },
    };
    const handle = mod.mountCloudCascadePanel(
      root,
      {},
      {
        autoLoad: false,
        managedLlamaServer: { getStatus: async () => status, configure: async () => status },
      },
    );
    cleanups.push(() => handle.unmount());
    await handle.refresh();
    const text = root.textContent ?? "";
    expect(text).toContain("Built-in engine · standing in");
    expect(text).toContain(
      `${LINE} To try the server again, use Retry on Mission Control's Repair log.`,
    );
    expect(text).not.toContain("Managed llama-server error");
    expect(text).not.toContain(SERVER_PATH);
  });
});
