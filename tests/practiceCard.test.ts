/**
 * The practice on the coach cards (phase 9 E1, R37). Her end line and "Did it work?" are on the
 * cards whether her voice speaks or not; the main window's card has the practice buttons
 * ([Hint] [Show me again] [Done], [It worked] [It didn't] while "Did it work?" is asked, a button
 * per part while "Which part?" is), and each sends its action to her practice through its own
 * channel: embedded to her daemon's runs in this process, attached to `lessons.command`. The
 * screen-wide overlay stays display only: it shows her line and drops the generic voice hints.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Window, type HTMLElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  GuidedCoach,
  type CoachOverlayPayload,
  type GuidedCoachOptions,
} from "../src/core/guidedCoachCore.ts";
import type { OutcomeDeps } from "../src/core/lessonOutcome.ts";
import { LessonsStore, type LessonDraft } from "../src/core/lessons.ts";
import { PRACTICE_LINES, PracticeRuns, type PracticeAction } from "../src/core/practiceRun.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import {
  GuidedCoachOverlayWindow,
  type CoachOverlayRenderPayload,
  type CoachOverlayWindowLike,
} from "../src/main/guidedCoachOverlay.ts";
import {
  mainCoachCardState,
  parsePracticeCardAction,
  PRACTICE_CARD_CHANNEL,
  registerPracticeCardIpc,
} from "../src/main/practiceCardIpc.ts";
import { practiceLineSpeaker } from "../src/main/voiceControl.ts";
import type { CoachOverlayStepState, CoachPracticeCardAction } from "../src/shared/ipc.ts";
import { electronBus, resetElectronBus } from "./helpers/electronStandIn.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = join(import.meta.dirname, "..");
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  resetElectronBus();
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

const LESSON = { lessonId: "lesson-1", name: "Export the hero" };

function payload(practice?: CoachOverlayPayload["practice"]): CoachOverlayPayload {
  return {
    sessionId: "s1",
    active: true,
    stepIndex: 0,
    totalSteps: 4,
    label: "Step 1 of 4",
    title: "Step 1 of 4",
    instruction: PRACTICE_LINES.hintInstruction,
    targetRect: null,
    windowTitle: null,
    targetVerified: false,
    highlight: null,
    ariaAnnouncement: "Step 1 of 4.",
    reanchorRequired: false,
    ...(practice ? { practice } : {}),
  };
}

/** A page holding the main window's real coach card, from index.html, as `document`. */
async function mainCard(): Promise<{
  get(id: string): HTMLElement;
  buttons(id: string): HTMLElement[];
}> {
  const html = await readFile(join(ROOT, "src/renderer/index.html"), "utf8");
  const start = html.indexOf('<section\n      id="coach-overlay"');
  const end = html.indexOf("</section>", start);
  expect(start).toBeGreaterThan(0);
  const win = new Window({ url: "http://127.0.0.1/index.html" });
  win.document.write(`<!doctype html><html><body>${html.slice(start, end + 10)}</body></html>`);
  const prevDoc = (globalThis as Record<string, unknown>)["document"];
  (globalThis as Record<string, unknown>)["document"] = win.document;
  cleanups.push(() => {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
    else (globalThis as Record<string, unknown>)["document"] = prevDoc;
    void win.happyDOM.close();
  });
  const get = (id: string): HTMLElement => {
    const found = win.document.getElementById(id);
    if (!found) throw new Error(`no #${id}`);
    return found as unknown as HTMLElement;
  };
  return {
    get,
    buttons: (id) => [...get(id).querySelectorAll("button")] as unknown as HTMLElement[],
  };
}

type CardSend = (action: CoachPracticeCardAction, pick?: string) => void;

/** The renderer's modules, loaded by URL: they are built for the page, not this program. */
interface CardModule {
  renderCoachPracticeCard(step: CoachOverlayStepState | null, send: CardSend): void;
  wireCoachPracticeButtons(send: CardSend): void;
}
interface OverlayModule {
  renderCoachOverlay(payload: CoachOverlayRenderPayload | null): void;
}

async function rendererModule<T>(file: string): Promise<T> {
  return (await import(pathToFileURL(join(ROOT, "src/renderer/src", file)).href)) as T;
}

async function cardModule(): Promise<CardModule> {
  return rendererModule<CardModule>("coachPracticeCard.ts");
}

describe("the main window's card state (both coach:step handlers)", () => {
  it("carries the practice's line, question and parts, and says when it is over", () => {
    expect(mainCoachCardState(null)).toBeNull();
    expect(mainCoachCardState({ ...payload(), active: false })).toBeNull();
    expect(mainCoachCardState(payload())).toEqual({
      title: "Step 1 of 4",
      instruction: PRACTICE_LINES.hintInstruction,
      stepIndex: 0,
      totalSteps: 4,
      ariaAnnouncement: "Step 1 of 4.",
    });
    expect(mainCoachCardState(payload({ ...LESSON }))?.practice).toEqual({ over: false });
    const line = PRACTICE_LINES.passed("hero.fbx", "Exports");
    expect(mainCoachCardState(payload({ ...LESSON, say: line }))?.practice).toEqual({
      say: line,
      over: true,
    });
    expect(
      mainCoachCardState(
        payload({ ...LESSON, say: PRACTICE_LINES.cannotCheck, asking: "did-it-work" }),
      )?.practice,
    ).toEqual({ say: PRACTICE_LINES.cannotCheck, asking: "did-it-work", over: false });
    const parts = [
      { number: 1, title: "Open File" },
      { number: 2, title: "Choose Export" },
    ];
    expect(
      mainCoachCardState(payload({ ...LESSON, asking: "which-part", parts }))?.practice,
    ).toEqual({ asking: "which-part", parts, over: false });
    // Parts go with "Which part?" only, and a malformed one from her daemon is dropped.
    expect(
      mainCoachCardState(payload({ ...LESSON, asking: "did-it-work", parts }))?.practice?.parts,
    ).toBeUndefined();
    expect(
      mainCoachCardState(
        payload({
          ...LESSON,
          asking: "which-part",
          parts: [{ number: 0, title: "x" }, { number: 2, title: 7 } as never, parts[0] as never],
        }),
      )?.practice?.parts,
    ).toEqual([{ number: 1, title: "Open File" }]);
  });

  it("index.ts sends it from the embedded and the attached coach:step handler", async () => {
    const src = await readFile(join(ROOT, "src/main/index.ts"), "utf8");
    const embedded = src.slice(src.indexOf("onCoachStep: (payload) => {"));
    expect(embedded.slice(0, embedded.indexOf("},\n"))).toContain(
      'sendToWindow("coach:step", mainCoachCardState(payload));',
    );
    const attached = src.slice(src.indexOf('} else if (ev.event === "coach:step") {'));
    expect(attached.slice(0, attached.indexOf("} else if", 1))).toContain(
      'sendToWindow("coach:step", mainCoachCardState(payload));',
    );
    expect(src.match(/sendToWindow\(\s*"coach:step"/g)).toHaveLength(2);
    // Its buttons' channel is registered once, on her daemon's own runs or the attached link.
    const registration = src.slice(src.indexOf("registerPracticeCardIpc({"));
    expect(registration.slice(0, registration.indexOf("});"))).toContain(
      "practiceRuns: () => daemon?.getPracticeRuns() ?? null,",
    );
  });
});

describe("the main window's practice buttons", () => {
  it("are labelled exactly, and each sends its action", async () => {
    const page = await mainCard();
    const { renderCoachPracticeCard, wireCoachPracticeButtons } = await cardModule();
    const sent: [CoachPracticeCardAction, string | undefined][] = [];
    const send = (action: CoachPracticeCardAction, pick?: string): void => {
      sent.push([action, pick]);
    };
    wireCoachPracticeButtons(send);
    expect(page.buttons("coach-practice-actions").map((b) => b.textContent)).toEqual([
      "Hint",
      "Show me again",
      "Done",
    ]);
    expect(page.buttons("coach-practice-answer").map((b) => b.textContent)).toEqual([
      "It worked",
      "It didn't",
    ]);
    for (const button of [
      ...page.buttons("coach-practice-actions"),
      ...page.buttons("coach-practice-answer"),
    ]) {
      button.click();
    }
    expect(sent).toEqual([
      ["hint", undefined],
      ["again", undefined],
      ["done", undefined],
      ["yes", undefined],
      ["no", undefined],
    ]);

    const parts = [
      { number: 1, title: "Open File" },
      { number: 2, title: "<b>Choose</b> Export" },
    ];
    renderCoachPracticeCard(
      mainCoachCardState(payload({ ...LESSON, asking: "which-part", parts })),
      send,
    );
    const partButtons = page.buttons("coach-practice-parts");
    expect(partButtons.map((b) => b.textContent)).toEqual([
      "1. Open File",
      "2. <b>Choose</b> Export",
    ]);
    expect(page.get("coach-practice-parts").querySelector("b")).toBeNull();
    partButtons[1]?.click();
    expect(sent.at(-1)).toEqual(["pick", "2"]);
  });

  it("shows It worked / It didn't only while Did it work? is asked, and parts only while Which part? is", async () => {
    const page = await mainCard();
    const { renderCoachPracticeCard } = await cardModule();
    const send = vi.fn();
    const shown = () => ({
      say: page.get("coach-practice-say").hidden
        ? null
        : page.get("coach-practice-say").textContent,
      actions: !page.get("coach-practice-actions").hidden,
      answer: !page.get("coach-practice-answer").hidden,
      parts: page.get("coach-practice-parts").hidden
        ? 0
        : page.buttons("coach-practice-parts").length,
    });
    const render = (p?: CoachOverlayPayload["practice"]): void =>
      renderCoachPracticeCard(mainCoachCardState(payload(p)), send);

    render();
    expect(shown()).toEqual({ say: null, actions: false, answer: false, parts: 0 });
    render({ ...LESSON });
    expect(shown()).toEqual({ say: null, actions: true, answer: false, parts: 0 });
    render({ ...LESSON, say: PRACTICE_LINES.cannotCheck, asking: "did-it-work" });
    expect(shown()).toEqual({
      say: PRACTICE_LINES.cannotCheck,
      actions: false,
      answer: true,
      parts: 0,
    });
    render({
      ...LESSON,
      asking: "which-part",
      parts: [
        { number: 1, title: "Open File" },
        { number: 2, title: "Save" },
      ],
    });
    expect(shown()).toEqual({ say: null, actions: true, answer: false, parts: 2 });
    const line = PRACTICE_LINES.failed("*.fbx", "Exports");
    render({ ...LESSON, say: line });
    expect(shown()).toEqual({ say: line, actions: false, answer: false, parts: 0 });
    renderCoachPracticeCard(null, send);
    expect(shown()).toEqual({ say: null, actions: false, answer: false, parts: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the practice buttons' channel", () => {
  function registered(over: { attached?: boolean } = {}) {
    const fromMain = { id: 1 };
    const commands: [PracticeAction, string | undefined][] = [];
    const calls: [string, Record<string, unknown> | undefined][] = [];
    const runs = {
      command: async (action: PracticeAction, pick?: string) => {
        commands.push([action, pick]);
        return true;
      },
    };
    registerPracticeCardIpc({
      fromMainWindow: (event) => event.sender === (fromMain as unknown),
      practiceRuns: () => (over.attached ? null : runs),
      attachedClient: () =>
        over.attached
          ? {
              call: async <T>(method: string, params?: Record<string, unknown>) => {
                calls.push([method, params]);
                return { acted: true, running: true } as T;
              },
            }
          : null,
    });
    const handlers = electronBus().onHandlers.get(PRACTICE_CARD_CHANNEL) ?? [];
    expect(handlers).toHaveLength(1);
    const send = async (raw: unknown, sender: unknown = fromMain): Promise<void> => {
      handlers[0]?.({ sender } as never, raw);
      // The action goes on without the page waiting; let it reach its target.
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    return { send, commands, calls };
  }

  it("embedded: each button's action reaches her daemon's practice runs", async () => {
    const { send, commands, calls } = registered();
    for (const action of ["hint", "again", "done", "yes", "no"]) await send({ action });
    await send({ action: "pick", pick: "3" });
    expect(commands).toEqual([
      ["hint", undefined],
      ["again", undefined],
      ["done", undefined],
      ["yes", undefined],
      ["no", undefined],
      ["pick", "3"],
    ]);
    expect(calls).toEqual([]);
  });

  it("attached: each button's action goes to lessons.command", async () => {
    const { send, commands, calls } = registered({ attached: true });
    for (const action of ["hint", "again", "done", "yes", "no"]) await send({ action });
    await send({ action: "pick", pick: "2" });
    expect(calls).toEqual([
      ["lessons.command", { action: "hint" }],
      ["lessons.command", { action: "again" }],
      ["lessons.command", { action: "done" }],
      ["lessons.command", { action: "yes" }],
      ["lessons.command", { action: "no" }],
      ["lessons.command", { action: "pick", pick: "2" }],
    ]);
    expect(commands).toEqual([]);
  });

  it("refuses another window, any other action, and a pick that is missing or over 200 characters", async () => {
    const { send, commands } = registered();
    await send({ action: "done" }, { id: 2 });
    await send({ action: "jump" });
    await send("done");
    await send(null);
    await send({ action: "pick" });
    await send({ action: "pick", pick: "   " });
    await send({ action: "pick", pick: "x".repeat(201) });
    expect(commands).toEqual([]);
    await send({ action: "pick", pick: "x".repeat(200) });
    expect(commands).toHaveLength(1);
    expect(parsePracticeCardAction({ action: "done", pick: "ignored" })).toEqual({
      action: "done",
    });
  });
});

describe("the screen-wide overlay card (display only)", () => {
  function mockWindow(sent: { channel: string; payload: unknown }[]): CoachOverlayWindowLike {
    const win: CoachOverlayWindowLike & { destroyed: boolean } = {
      destroyed: false,
      webContents: {
        send: (channel, p) => sent.push({ channel, payload: p }),
        setWindowOpenHandler: () => undefined,
        on: () => undefined,
      },
      isDestroyed: () => win.destroyed,
      setIgnoreMouseEvents: () => undefined,
      setAlwaysOnTop: () => undefined,
      setVisibleOnAllWorkspaces: () => undefined,
      setBounds: () => undefined,
      setSize: () => undefined,
      getSize: () => [1920, 1080],
      setResizable: () => undefined,
      setMinimumSize: () => undefined,
      setMaximumSize: () => undefined,
      showInactive: () => undefined,
      hide: () => undefined,
      destroy: () => {
        win.destroyed = true;
      },
      once: () => undefined,
      on: () => undefined,
      loadURL: () => undefined,
    } as CoachOverlayWindowLike & { destroyed: boolean };
    return win;
  }

  it("carries the practice into its render payload, without any buttons", async () => {
    const overlay = new GuidedCoachOverlayWindow({
      appOrigin: "astranavi://app",
      linuxDesktopEnv: null,
      getTargetWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1040 }),
      createWindow: () => mockWindow([]),
      registerIpcReady: () => undefined,
    });
    cleanups.push(() => overlay.dispose());
    const line = PRACTICE_LINES.passed("hero.fbx", "Exports");
    expect(await overlay.showStep(payload({ ...LESSON, say: line }))).toBe(true);
    expect(overlay.currentPayload?.practice).toEqual({ ...LESSON, say: line });
    expect(await overlay.showStep(payload())).toBe(true);
    expect(overlay.currentPayload?.practice).toBeUndefined();
  });

  it("shows her line and drops the generic voice hints while a practice runs", async () => {
    const html = await readFile(join(ROOT, "src/renderer/coach.html"), "utf8");
    const win = new Window({ url: "http://127.0.0.1/coach.html" });
    win.document.write(html);
    const prevDoc = (globalThis as Record<string, unknown>)["document"];
    (globalThis as Record<string, unknown>)["document"] = win.document;
    cleanups.push(() => {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>)["document"];
      else (globalThis as Record<string, unknown>)["document"] = prevDoc;
      void win.happyDOM.close();
    });
    const { renderCoachOverlay } = await rendererModule<OverlayModule>("coach.ts");
    const el = (id: string) => win.document.getElementById(id) as unknown as HTMLElement;
    const render = (practice?: CoachOverlayRenderPayload["practice"]): void =>
      renderCoachOverlay({
        ...payload(),
        viewport: { width: 1280, height: 720 },
        ...(practice ? { practice } : {}),
      });

    render();
    expect(el("coach-voice-hints").hidden).toBe(false);
    expect(el("coach-voice-hints").textContent).toContain("stop coaching");
    expect(el("coach-practice-say").hidden).toBe(true);

    render({ ...LESSON });
    expect(el("coach-voice-hints").hidden).toBe(true);
    expect(el("coach-practice-say").hidden).toBe(true);

    render({ ...LESSON, say: PRACTICE_LINES.cannotCheck, asking: "did-it-work" });
    expect(el("coach-practice-say").hidden).toBe(false);
    expect(el("coach-practice-say").textContent).toBe(PRACTICE_LINES.cannotCheck);
    expect(el("coach-step-card").querySelectorAll("button")).toHaveLength(0);

    renderCoachOverlay(null);
    expect(el("coach-practice-say").textContent).toBe("");
  });
});

describe("her end line with her voice muted", () => {
  it("is on both cards though nothing is spoken", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-practice-card-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const saveDeps: OutcomeDeps = {
      fs: {
        realpath: async (p: string) => p,
        readdir: async () => ["hero.fbx"],
        lstat: async () => ({
          isFile: () => true,
          isSymbolicLink: () => false,
          isDirectory: () => true,
          size: 100,
          mtimeMs: Date.now() + 60_000,
        }),
      },
      dataDir: "/nowhere/data",
      exclusionPolicy: () => null,
      wait: async () => undefined,
      platform: "linux",
      insideDataDir: async () => false,
    };
    const store = new LessonsStore(join(dir, "lessons.json"), {
      encryptedStore: new EncryptedStore({ dataDir: dir, key: randomBytes(32) }),
      outcomeDeps: saveDeps,
    });
    await store.load();
    const draft: LessonDraft = {
      name: "Export the hero",
      steps: [{ title: "Save", instruction: "Press Save." }],
      outcome: { folder: "/home/owner/Exports", pattern: "*.fbx" },
    };
    const lesson = await store.addLesson(draft);

    const page = await mainCard();
    const { renderCoachPracticeCard } = await cardModule();
    // Her voice is muted: the line handed to it goes nowhere.
    const handed: string[] = [];
    const speak = practiceLineSpeaker((said) => {
      handed.push(said);
    });
    let mainState: CoachOverlayStepState | null = null;
    const overlayPayloads: CoachOverlayPayload[] = [];
    const coach = new GuidedCoach({
      spatialBinder: {
        capture: async () => ({ window: null, excluded: false }),
      } as unknown as SpatialContextBinder,
      platformAdapter: {
        platform: "linux",
        windowManager: { layout: async () => ({ windows: [] }) },
        accessibilityTree: {
          controls: async () => ({ window: "w", more: 0, text: [], controls: [] }),
        },
      } as unknown as NonNullable<GuidedCoachOptions["platformAdapter"]>,
      // As index.ts: the overlay, her voice and the main window's card each get the payload.
      onHighlight: (p) => {
        if (p) overlayPayloads.push(p);
        speak(p);
        mainState = mainCoachCardState(p);
        renderCoachPracticeCard(mainState, () => undefined);
      },
    });
    const runs = new PracticeRuns({
      store,
      coach,
      outcomeDeps: saveDeps,
      layout: async () => [],
      isOwnWindow: () => false,
      now: () => Date.now(),
    });
    expect(await runs.start(lesson.id)).toMatchObject({ started: true });
    expect(await runs.command("done")).toBe(true);
    await runs.settled();

    const line = PRACTICE_LINES.passed("hero.fbx", "Exports");
    // Offered to her voice once, and on both cards whatever her voice did with it.
    expect(handed).toEqual([line]);
    expect(page.get("coach-practice-say").hidden).toBe(false);
    expect(page.get("coach-practice-say").textContent).toBe(line);
    expect((mainState as CoachOverlayStepState | null)?.practice).toEqual({
      say: line,
      over: true,
    });
    expect(overlayPayloads.at(-1)?.practice?.say).toBe(line);
  });
});
