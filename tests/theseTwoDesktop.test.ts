/**
 * "These two" (8A) in desktop main: the mark and dismiss keys, his marks by voice, the setting
 * that keeps the accessibility switch on, and the daemon's `marks` views passed to her window with
 * their paths stripped. The daemon is the real wiring over a stand-in desktop
 * (helpers/theseTwoWiringRig.ts), or a real IPC server in a temp folder; her window, the clipboard
 * and the global shortcuts are fakes. No window opens, no key is pressed, no keyring is touched.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstraBridgeWsClient } from "../ide-bridge/vscode/src/bridgeClient.ts";
import type { Brain } from "../src/core/brain.ts";
import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import {
  parseFastVoiceCommand,
  tryHandleFastVoiceCommand,
  type FastVoiceMarks,
} from "../src/core/fastVoiceCommands.ts";
import { IdeBridgeServer } from "../src/core/ideBridge.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { IDE_ONLY_SAID } from "../src/core/theseTwo/capture.ts";
import { hashClipboardText } from "../src/core/theseTwo/clipboardMark.ts";
import { SelfEcho } from "../src/core/voice/selfEchoWords.ts";
import { AttachedDaemonClient } from "../src/daemon/attachedClient.ts";
import { buildMarksRpcHandlers } from "../src/daemon/handlers/marksHandlers.ts";
import { DaemonIpcClient, DaemonIpcServer } from "../src/daemon/ipcServer.ts";
import { DetailJumps, relayBrainEvent, shownItem } from "../src/main/detailJumps.ts";
import {
  markKeyBindings,
  registerShortcuts,
  TheseTwoDesktop,
  type TheseTwoDesktopDeps,
} from "../src/main/theseTwoDesktop.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { BrainEvent, MarksView, MarkView, VoiceEvent } from "../src/shared/ipc.ts";
import {
  openSettingsPage,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { selectedText, T0, wiringRig, type WiringRig } from "./helpers/theseTwoWiringRig.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const cleanups: (() => Promise<unknown> | unknown)[] = [];
let opening: Promise<SettingsPage> | null = null;

afterEach(async () => {
  const pending = opening;
  opening = null;
  try {
    await (await pending?.catch(() => null))?.close();
  } finally {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.restoreAllMocks();
  }
});

function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  opening = openSettingsPage(options);
  return opening;
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  return dir;
}

/** The setting's text, exactly as the brief has it. */
const KEEP_ON_TEXT =
  "Lets Astra read what you select in Firefox and Konsole when you mark it. Programs use a little more memory and processor while it is on (Firefox: about 35 MB on a long page; no measurable processor time).";

type MarksCalls = Parameters<typeof buildMarksRpcHandlers>[0];

interface Call {
  method: string;
  params: Record<string, unknown>;
}

/** The daemon's marks calls, run in this process through the real handlers (their checks too). */
function inProcess(marks: MarksCalls): {
  call: TheseTwoDesktopDeps["call"];
  calls: Call[];
  captures: () => Record<string, unknown>[];
} {
  const handlers = buildMarksRpcHandlers(marks);
  const calls: Call[] = [];
  return {
    calls,
    captures: () => calls.filter((c) => c.method === "marks.capture").map((c) => c.params),
    call: async (method, params = {}) => {
      calls.push({ method, params });
      const handler = handlers[method];
      if (!handler) throw new Error(`no ${method} here`);
      return handler(params, { emitEvent: () => undefined });
    },
  };
}

function desktopDeps(over: Partial<TheseTwoDesktopDeps> = {}): TheseTwoDesktopDeps {
  return {
    platform: "linux",
    call: () => Promise.reject(new Error("no daemon here")),
    jumps: { issue: async (items) => items.map(shownItem) },
    toWindow: () => undefined,
    sayReadOut: () => undefined,
    readClipboard: () => Promise.reject(new Error("no clipboard here")),
    window: () => null,
    locked: () => false,
    ...over,
  };
}

function markView(label: "A" | "B", over: Partial<MarkView> = {}): MarkView {
  return {
    label,
    source: "Konsole",
    route: "atspi",
    takenAt: T0,
    place: null,
    revision: null,
    preview: `what ${label} holds`,
    moreLines: 0,
    cut: false,
    stale: null,
    hidden: false,
    ...over,
  };
}

function viewOf(marks: MarkView[], over: Partial<MarksView> = {}): MarksView {
  return { marks, evidence: [], notice: null, awaitingCopy: false, ...over };
}

interface FakeWindow {
  visible: boolean;
  shown: number;
  isVisible(): boolean;
  showInactive(): void;
}

/** Her window as push-to-talk handles it: shown inactive, or not at all. No focus method exists. */
function hiddenWindow(): FakeWindow {
  const win: FakeWindow = {
    visible: false,
    shown: 0,
    isVisible: () => win.visible,
    showInactive: () => {
      win.shown += 1;
      win.visible = true;
    },
  };
  return win;
}

function marksSent(events: BrainEvent[]): MarksView[] {
  return events.flatMap((event) => (event.type === "marks" ? [event.view] : []));
}

/** Every file under `dir` whose name ends in `.ts`. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

describe("the setting and the keys", () => {
  it(
    "keepAccessibilityOn is off by default",
    async () => {
      expect(ConfigSchema.parse({}).theseTwo.keepAccessibilityOn).toBe(false);
      // Never turned on by her: no code sets it to true.
      const root = join(import.meta.dirname, "../src");
      for (const file of sourceFiles(root)) {
        expect(readFileSync(file, "utf8"), file).not.toMatch(/keepAccessibilityOn:\s*true/);
      }

      const settings = await open({
        seed: ({ config }) =>
          config.update({ theseTwo: { keepAccessibilityOn: false, chromeNoteShown: true } }),
      });
      expect(settings.input("keepAccessibilityOn").checked).toBe(false);
      expect(settings.text("keepAccessibilityOn-row")).toBe(
        `Keep accessibility on for marking ${KEEP_ON_TEXT}`,
      );
      // Selections are read over the accessibility bus on Linux alone; elsewhere it is not offered.
      if (process.platform !== "linux") {
        expect(settings.isShown("keepAccessibilityOn-row")).toBe(false);
        return;
      }
      expect(settings.isShown("keepAccessibilityOn-row")).toBe(true);

      settings.setChecked("keepAccessibilityOn", true);
      await settings.settle();
      // Only his click turns it on; the Chrome note's flag is kept beside it.
      expect(settings.config.value.theseTwo).toEqual({
        keepAccessibilityOn: true,
        chromeNoteShown: true,
      });
      expect((await settings.savedConfig())["theseTwo"]).toMatchObject({
        keepAccessibilityOn: true,
      });
      settings.setChecked("keepAccessibilityOn", false);
      await settings.settle();
      expect(settings.config.value.theseTwo).toEqual({
        keepAccessibilityOn: false,
        chromeNoteShown: true,
      });
      expect(settings.stamp()).toMatchObject({ failed: false });
    },
    testLimit(30_000),
  );

  it(
    "the mark key captures, and shows a hidden window without focus",
    async () => {
      const rig = wiringRig();
      rig.selection.next = selectedText("error: the build failed here");
      const daemon = inProcess(rig.wiring);
      const win = hiddenWindow();
      const locked = { value: false };
      const desktop = new TheseTwoDesktop(
        desktopDeps({ call: daemon.call, window: () => win, locked: () => locked.value }),
      );
      const bound = new Map<string, () => void>();
      const keys = { ...ConfigSchema.parse({}).hotkeys, dismissMarks: "Alt+Shift+N" };
      const { failed } = registerShortcuts(markKeyBindings(keys, desktop), {
        register: (accelerator, callback) => {
          bound.set(accelerator, callback);
          return true;
        },
      });
      expect(failed).toEqual([]);
      expect([...bound.keys()]).toEqual(["Alt+Shift+M", "Alt+Shift+N"]);

      bound.get("Alt+Shift+M")?.();
      await vi.waitFor(() =>
        expect(
          rig
            .views()
            .at(-1)
            ?.marks.map((m) => m.label),
        ).toEqual(["A"]),
      );
      expect(win.shown).toBe(1);
      // On Linux the daemon reads the selection and Klipper itself: nothing is handed over.
      expect(daemon.captures()).toEqual([{}]);

      // Shown already: shown no more.
      rig.selection.next = selectedText("warning: and this one");
      await desktop.pressMark();
      expect(
        rig
          .views()
          .at(-1)
          ?.marks.map((m) => m.label),
      ).toEqual(["A", "B"]);
      expect(win.shown).toBe(1);

      // The dismiss key forgets both.
      bound.get("Alt+Shift+N")?.();
      await vi.waitFor(() => expect(rig.views().at(-1)?.marks).toEqual([]));

      // Locked: her window is not shown for it.
      win.visible = false;
      locked.value = true;
      await desktop.pressMark();
      expect(win.shown).toBe(1);
    },
    testLimit(20_000),
  );

  it(
    "a refused mark key is reported like the other shortcuts",
    async () => {
      const refused = new Set(["Alt+Shift+M"]);
      const registered: string[] = [];
      const pressed: string[] = [];
      const desktop = {
        pressMark: async () => void pressed.push("mark"),
        pressDismiss: async () => void pressed.push("dismiss"),
      };
      const settings = await open({
        deps: ({ config }) => ({
          applyHotkeys: () =>
            registerShortcuts(markKeyBindings(config.value.hotkeys, desktop), {
              register: (accelerator) => {
                if (refused.has(accelerator)) return false;
                registered.push(accelerator);
                return true;
              },
            }),
        }),
      });
      expect(settings.input("hotkey-mark").value).toBe("Alt+Shift+M");
      expect(settings.input("hotkey-dismiss").value).toBe("");

      settings.fill("hotkey-ptt", "");
      settings.click("hotkey-save");
      await settings.settle();
      expect(settings.stamp()).toMatchObject({
        text: "Could not register shortcut: Alt+Shift+M. Another app may already be using it.",
        failed: true,
      });
      expect(settings.text("hotkey-status")).toBe("Not applied.");

      settings.fill("hotkey-mark", "Ctrl+Alt+M");
      settings.fill("hotkey-dismiss", "Ctrl+Alt+N");
      settings.click("hotkey-save");
      await settings.settle();
      expect(settings.stamp()).toMatchObject({ text: "Saved", failed: false });
      expect(settings.text("hotkey-status")).toBe("Active.");
      expect(settings.config.value.hotkeys).toMatchObject({
        markSelection: "Ctrl+Alt+M",
        dismissMarks: "Ctrl+Alt+N",
      });
      expect(registered).toEqual(["Ctrl+Alt+M", "Ctrl+Alt+N"]);

      // A key the desktop throws on is refused too, and the others still go in.
      const thrown = registerShortcuts(
        [
          ["Nonsense+Key", () => undefined],
          ["Alt+Shift+Q", () => undefined],
        ],
        {
          register: (accelerator) => {
            if (accelerator === "Nonsense+Key") throw new Error("not an accelerator");
            return true;
          },
        },
      );
      expect(thrown).toEqual({ failed: ["Nonsense+Key"] });
      expect(pressed).toEqual([]);
    },
    testLimit(30_000),
  );
});

describe("his marks by voice", () => {
  /** A listening desktop voice that speaks every line, on a clock the test steps (as G26's tests). */
  async function marksVoice(marks: FastVoiceMarks, locked: { value: boolean }) {
    const BASE = 1_800_000_000_000;
    const dir = await tempDir("astra-these-two-voice-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    cleanups.push(() => config.whenSaved());
    await config.update({
      handsOff: false,
      voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
    });
    // Her lines are sent just before they play: a chunk unplayed for 15 s is forgotten.
    let clock = BASE + 19_000;
    const sends: { text: string; options: { overReadOut?: boolean } }[] = [];
    let heardNext: ((heard: VoiceEvent) => void) | null = null;
    let sentNext: (() => void) | null = null;
    const audios: Extract<VoiceEvent, { type: "audio" }>[] = [];
    const brain = {
      send: (text: string, options: { overReadOut?: boolean } = {}) => {
        sends.push({ text, options });
        sentNext?.();
      },
      isDryRunMode: () => false,
      interrupt: () => undefined,
      standingPolicy: () => ({ workspace: dir, handsOff: false }),
    } as unknown as Brain;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => brain,
      marks: () => marks,
      isScreenLocked: () => locked.value,
      sendToWindow: (channel, payload) => {
        const event = payload as VoiceEvent | undefined;
        if (channel !== "voice:event" || !event) return;
        if (event.type === "heard") {
          const done = heardNext;
          heardNext = null;
          done?.(event);
        } else if (event.type === "audio" && event.chunkId !== undefined) {
          audios.push(event);
        }
      },
      spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      now: () => new Date(clock),
      selfEcho: new SelfEcho({ now: () => clock }),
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
      options: {
        onUtterance: (
          text: string,
          sttMs: number,
          speaker: null,
          stats: { signalRms: number; noiseFloorRms: number },
          meta: { speechStartAt: number; speechEndAt: number },
        ) => void;
      };
    };
    listener.warm = async () => undefined;
    controller.setListening(true);
    const utter = (words: string, startMs: number): void => {
      clock = BASE + startMs + 600;
      listener.options.onUtterance(
        words,
        120,
        null,
        { signalRms: 0.1, noiseFloorRms: 0.01 },
        { speechStartAt: BASE + startMs, speechEndAt: BASE + startMs + 600 },
      );
    };
    return {
      controller,
      sends,
      /** Her line plays from `startMs` for 3 s, once it has been sent to be played. */
      playing: async (line: string, startMs: number): Promise<void> => {
        await vi.waitFor(() => expect(audios.some((audio) => audio.text === line)).toBe(true));
        const chunk = audios.find((audio) => audio.text === line);
        clock = BASE + startMs;
        controller.ackPlaybackStart({
          chunkId: chunk?.chunkId ?? -1,
          startedAtMs: BASE + startMs,
          durationMs: 3000,
          phase: "started",
        });
      },
      /** His words answered here, without the brain. */
      say: (words: string, startMs: number): Promise<VoiceEvent> => {
        const heard = new Promise<VoiceEvent>((resolve) => {
          heardNext = resolve;
        });
        utter(words, startMs);
        return heard;
      },
      /** His words as the brain got them; rejects at once if they were answered here instead. */
      sayToBrain: async (words: string, startMs: number) => {
        const sent = new Promise<void>((resolve, reject) => {
          sentNext = resolve;
          heardNext = (heard) => {
            if (heard.type === "heard" && heard.noReply === true) {
              reject(new Error(`answered without the brain: ${words}`));
            }
          };
        });
        utter(words, startMs);
        await sent;
        return sends.at(-1);
      },
    };
  }

  function voiceMarks(): { marks: FastVoiceMarks; asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      marks: {
        capture: async (label) => void asked.push(`capture ${label ?? "next"}`),
        forget: async (which) => {
          asked.push(`forget ${which}`);
          return `Forgot ${which}.`;
        },
        reanchor: async (which) => {
          asked.push(`reanchor ${which}`);
          return `Re-anchored ${which}.`;
        },
      },
    };
  }

  /** Her capture line: one sentence with no comma, so it plays as one chunk. */
  const LINE = "A: 12 lines copied from Firefox.";

  it(
    "marking by voice is refused over her read-out; forgetting works over it and while locked",
    async () => {
      const { marks, asked } = voiceMarks();
      const locked = { value: false };
      const v = await marksVoice(marks, locked);
      v.controller.sayReadOut(LINE);
      await v.playing(LINE, 20_000);

      // Words that start inside her line may be her line: they go to the brain, flagged.
      const inside = await v.sayToBrain("mark this", 21_000);
      expect(inside).toMatchObject({ text: "mark this", options: { overReadOut: true } });
      expect(asked).toEqual([]);
      expect(await v.say("forget A", 21_500)).toMatchObject({ noReply: true });
      expect(asked).toEqual(["forget A"]);

      // After it, his words.
      expect(await v.say("mark this as B", 30_000)).toMatchObject({ noReply: true });
      expect(asked).toEqual(["forget A", "capture B"]);

      // Locked: forgetting still works; marking and re-anchoring do not.
      locked.value = true;
      expect(await v.say("clear both", 40_000)).toMatchObject({ noReply: true });
      expect(await v.say("mark this", 42_000)).toMatchObject({ noReply: true });
      expect(await v.say("re-anchor A", 44_000)).toMatchObject({ noReply: true });
      expect(asked).toEqual(["forget A", "capture B", "forget both"]);
      expect(v.sends).toHaveLength(1);
    },
    testLimit(20_000),
  );

  it(
    '"yes" alone does not re-anchor; "re-anchor A" does',
    async () => {
      let a = markView("A", {
        place: "Source/Shooter/MyActor.cpp:120-133",
        stale: { moved: { from: 120, to: 131 } },
      });
      const b = markView("B", { place: "ShooterGame.log:4212" });
      const answered: [string, boolean][] = [];
      const daemon = inProcess({
        capture: async () => viewOf([a, b]),
        forget: async () => viewOf([a, b]),
        list: () => viewOf([a, b]),
        reanchor: async (label, accept) => {
          answered.push([label, accept]);
          if (label === "A" && accept) {
            a = { ...a, stale: null, place: "Source/Shooter/MyActor.cpp:131-144" };
          }
          return viewOf([a, b]);
        },
      });
      const { voice } = new TheseTwoDesktop(desktopDeps({ call: daemon.call }));

      for (const words of ["yes", "Yes.", "yeah", "yes, re-anchor it", "anchor A"]) {
        expect(parseFastVoiceCommand(words), words).toBeNull();
        expect(await tryHandleFastVoiceCommand(words, { marks: voice }), words).toEqual({
          matched: false,
        });
      }
      // Nor over her read-out, where "re-anchor A" may be her own words.
      expect(
        await tryHandleFastVoiceCommand("re-anchor A", { marks: voice, overReadOut: true }),
      ).toEqual({ matched: false });
      expect(daemon.calls).toEqual([]);

      const res = await tryHandleFastVoiceCommand("Re-anchor A.", { marks: voice });
      expect(res).toMatchObject({ matched: true, ok: true, reply: "Re-anchored A." });
      expect(answered).toEqual([["A", true]]);
      expect(await tryHandleFastVoiceCommand("re-anchor both", { marks: voice })).toMatchObject({
        reply: "A and B haven't moved.",
      });
      expect(await tryHandleFastVoiceCommand("reanchor B", { marks: voice })).toMatchObject({
        reply: "B hasn't moved.",
      });
      expect(answered).toEqual([["A", true]]);

      // Gone, and not found again: she says she goes by the text.
      a = markView("A", { stale: { gone: true } });
      const lost = inProcess({
        capture: async () => viewOf([a]),
        forget: async () => viewOf([a]),
        list: () => viewOf([a]),
        reanchor: async () => viewOf([{ ...a, stale: null, place: null }]),
      });
      const lostVoice = new TheseTwoDesktop(desktopDeps({ call: lost.call })).voice;
      expect(await tryHandleFastVoiceCommand("re-anchor A", { marks: lostVoice })).toMatchObject({
        reply: "I couldn't find A again, so I'll go by the text you marked.",
      });
      expect(await tryHandleFastVoiceCommand("re-anchor B", { marks: lostVoice })).toMatchObject({
        reply: "B isn't marked.",
      });
    },
    testLimit(20_000),
  );

  it(
    "says what was forgotten, and still clears a copy being waited for when nothing is marked",
    async () => {
      let held: MarkView[] = [markView("A")];
      const daemon = inProcess({
        capture: async () => viewOf(held),
        forget: async (which) => {
          held = which === "both" ? [] : held.filter((m) => m.label !== which);
          return viewOf(held);
        },
        list: () => viewOf(held),
        reanchor: async () => viewOf(held),
      });
      const { voice } = new TheseTwoDesktop(desktopDeps({ call: daemon.call }));
      expect(await voice.forget("B")).toBe("B isn't marked.");
      expect(await voice.forget("both")).toBe("Cleared A.");
      expect(await voice.forget("A")).toBe("Nothing is marked.");
      expect(await voice.forget("both")).toBe("Nothing is marked.");
      held = [markView("A"), markView("B")];
      expect(await voice.forget("A")).toBe("Forgot A.");
      held = [markView("A"), markView("B")];
      expect(await voice.forget("both")).toBe("Cleared both.");
      expect(daemon.calls.filter((c) => c.method === "marks.forget").map((c) => c.params)).toEqual([
        { which: "both" },
        { which: "both" },
        { which: "A" },
        { which: "both" },
      ]);
    },
    testLimit(20_000),
  );

  it(
    "her capture line is spoken as a read-out",
    async () => {
      const { marks } = voiceMarks();
      const v = await marksVoice(marks, { value: false });
      const window: BrainEvent[] = [];
      const desktop = new TheseTwoDesktop(
        desktopDeps({
          toWindow: (event) => window.push(event),
          sayReadOut: (line) => v.controller.sayReadOut(line),
        }),
      );
      desktop.onMarks(viewOf([markView("A", { route: "clipboard" })], { notice: LINE }));
      await v.playing(LINE, 20_000);
      // The panel's live region gets the same line.
      await vi.waitFor(() => expect(marksSent(window).at(-1)?.notice).toBe(LINE));

      // Two words heard over it are not taken as his.
      const inside = await v.sayToBrain("go ahead", 21_000);
      expect(inside).toMatchObject({ text: "go ahead", options: { overReadOut: true } });
      const after = await v.sayToBrain("go ahead", 23_251);
      expect(after?.options).not.toHaveProperty("overReadOut");

      // A view sent again says nothing again.
      const said: string[] = [];
      const quiet = new TheseTwoDesktop(
        desktopDeps({
          call: async () => viewOf([markView("A")], { notice: "A: marked." }),
          sayReadOut: (line) => said.push(line),
          toWindow: (event) => window.push(event),
        }),
      );
      await quiet.resync();
      await vi.waitFor(() => expect(marksSent(window).at(-1)?.notice).toBeNull());
      expect(said).toEqual([]);
    },
    testLimit(20_000),
  );
});

describe("her marks in her window", () => {
  const HEALTHY = {
    ok: true,
    pid: process.pid,
    startedAt: null,
    uptimeMs: 1,
    safeMode: false,
    offline: null,
    subsystems: {},
  };

  it(
    "on re-attach the page gets the daemon's marks, so a restarted daemon clears the panel",
    async () => {
      const dir = await tempDir("astra-these-two-attach-");
      const socketPath = join(dir, "daemon.sock");
      const tokenFile = join(dir, "daemon.token");
      let live: WiringRig = wiringRig();
      live.selection.next = selectedText("the thing he marked");
      await live.wiring.capture();
      let lists = 0;
      const make = (): DaemonIpcServer => {
        const marks = buildMarksRpcHandlers(live.wiring);
        return new DaemonIpcServer({
          socketPath,
          tokenFile,
          handlers: {
            health: () => HEALTHY,
            ping: () => ({ ok: true }),
            ...marks,
            "marks.list": (params, ctx) => {
              lists += 1;
              return marks["marks.list"]?.(params, ctx);
            },
          },
        });
      };
      let server = make();
      await server.start();
      cleanups.push(() => server.stop());
      let ipc: DaemonIpcClient | null = null;
      const client = new AttachedDaemonClient({
        socketPath,
        tokenFile,
        createClient: (options) => (ipc = new DaemonIpcClient(options)),
      });
      cleanups.push(() => client.detach());
      await client.connectAndVerify();

      const window: BrainEvent[] = [];
      const desktop = new TheseTwoDesktop(
        desktopDeps({
          call: (method, params) => client.call(method, params),
          toWindow: (event) => window.push(event),
        }),
      );
      // As index.ts attaches: follow the link, and send what the daemon holds.
      cleanups.push(desktop.followLink(client));
      await desktop.resync();
      await vi.waitFor(() =>
        expect(
          marksSent(window)
            .at(-1)
            ?.marks.map((m) => m.label),
        ).toEqual(["A"]),
      );
      expect(lists).toBe(1);

      // The daemon restarts, holding nothing: the panel clears at the drop...
      live = wiringRig();
      await server.stop();
      server = make();
      await server.start();
      await vi.waitFor(() => expect(ipc?.isConnected()).toBe(false), { timeout: 5_000 });
      await vi.waitFor(() => expect(marksSent(window).at(-1)?.marks).toEqual([]));
      const sentAtDrop = marksSent(window).length;

      // ...and the next call's new connection asks the daemon again.
      await client.call("ping");
      await vi.waitFor(() => expect(lists).toBe(2), { timeout: 5_000 });
      await vi.waitFor(() => expect(marksSent(window).length).toBe(sentAtDrop + 1));
      expect(marksSent(window).at(-1)).toEqual(viewOf([]));

      // Once detached, a drop tells it nothing.
      await client.detach();
      await server.stop();
      expect(marksSent(window).length).toBe(sentAtDrop + 1);
    },
    testLimit(30_000),
  );

  async function writeSource(file: string): Promise<void> {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "// a source file\n", "utf8");
  }

  /** A real bridge with her own folder as its root, and a connected IDE that records each open. */
  async function bridgeWithIde(
    dir: string,
    own: string,
  ): Promise<{ bridge: IdeBridgeServer; opened: Record<string, unknown>[] }> {
    await mkdir(own, { recursive: true });
    const bridge = new IdeBridgeServer({
      port: 0,
      stateFilePath: join(dir, "ide-bridge.json"),
      allowedWorkspaces: [own],
    });
    await bridge.start();
    cleanups.push(() => bridge.stop());
    const opened: Record<string, unknown>[] = [];
    let welcomed: () => void = () => undefined;
    const welcome = new Promise<void>((resolve) => {
      welcomed = resolve;
    });
    const client = new AstraBridgeWsClient({
      getStateFileOverride: () => join(dir, "ide-bridge.json"),
      getReconnectMs: () => 200,
      getHelloPayload: () => ({
        clientId: "ide-marks",
        ide: "vscode",
        protocolVersion: 1,
        workspaces: [own],
        capabilities: ["openLocation"],
      }),
      callbacks: {
        onStateChange: () => undefined,
        onWelcome: () => welcomed(),
        onLog: () => undefined,
        onRpcRequest: async (method, params) => {
          if (method !== "ide/openLocation") throw new Error(`Unexpected RPC ${method}`);
          opened.push(params);
          return { ok: true, file: params["file"], line: params["line"] };
        },
      },
    });
    cleanups.push(() => client.dispose());
    await client.connect();
    await welcome;
    return { bridge, opened };
  }

  it(
    "the page never gets a mark's openPath or root; Open goes by jump id",
    async () => {
      const dir = await tempDir("astra-these-two-jumps-");
      const own = join(dir, "Shooter");
      const file = join(own, "Source", "Shooter", "MyActor.cpp");
      await writeSource(file);
      const { bridge, opened } = await bridgeWithIde(dir, own);
      const jumps = new DetailJumps({ bridge: () => bridge, approvedRoots: () => [] });
      const window: BrainEvent[] = [];
      const toWindow = (event: BrainEvent): void => void window.push(event);
      const desktop = new TheseTwoDesktop(desktopDeps({ jumps, toWindow }));
      const view = viewOf([
        markView("A", { place: "Source/Shooter/MyActor.cpp:118-131", openPath: file, root: own }),
        // Hidden: no jump, whatever came with it.
        markView("B", { hidden: true, preview: "", openPath: join(own, "kept-out.txt") }),
      ]);

      // Without the marks handler, the event never goes to the window as it came.
      expect(relayBrainEvent({ type: "marks", view }, jumps, toWindow)).toBeNull();
      expect(relayBrainEvent({ type: "marks", view }, jumps, toWindow, desktop)).toBeNull();
      await vi.waitFor(() => expect(window).toHaveLength(1));
      expect(JSON.stringify(window)).not.toContain(dir);
      const [a, b] = marksSent(window)[0]?.marks ?? [];
      expect(a).not.toHaveProperty("openPath");
      expect(a).not.toHaveProperty("root");
      expect(a?.place).toBe("Source/Shooter/MyActor.cpp:118-131");
      expect(b).not.toHaveProperty("jumpId");
      expect(b).not.toHaveProperty("openPath");

      // Open: by the id alone, at the mark's file and first line.
      expect(await jumps.open(a?.jumpId ?? "")).toEqual({ ok: true });
      expect(opened).toEqual([expect.objectContaining({ file, line: 118 })]);

      // A view sent again on resync is stripped the same way.
      const again = new TheseTwoDesktop(desktopDeps({ jumps, toWindow, call: async () => view }));
      await again.resync();
      await vi.waitFor(() => expect(window).toHaveLength(2));
      expect(JSON.stringify(window)).not.toContain(dir);
      expect(marksSent(window)[1]?.marks[0]?.jumpId).toEqual(expect.any(String));
    },
    testLimit(30_000),
  );

  it(
    "on Windows the key sends the clipboard's hash first and its text only when a copy is awaited",
    async () => {
      for (const platform of ["win32", "darwin"] as const) {
        const rig = wiringRig();
        rig.platform = "win32";
        const daemon = inProcess(rig.wiring);
        const clipboard = { text: "on his clipboard before", reads: 0 };
        const desktop = new TheseTwoDesktop(
          desktopDeps({
            platform,
            call: daemon.call,
            readClipboard: async () => {
              clipboard.reads += 1;
              return clipboard.text;
            },
          }),
        );
        await desktop.pressMark();
        expect(daemon.captures(), platform).toEqual([
          { clipboardHash: hashClipboardText("on his clipboard before") },
        ]);
        expect(rig.views().at(-1)?.awaitingCopy, platform).toBe(true);

        clipboard.text = "the words he copied";
        await desktop.pressMark();
        expect(daemon.captures()[1], platform).toEqual({ clipboardText: "the words he copied" });
        const [a] = rig.views().at(-1)?.marks ?? [];
        expect(a, platform).toMatchObject({ label: "A", route: "clipboard" });
        expect(a?.preview, platform).toContain("the words he copied");
        // Klipper is never read there.
        expect(rig.clip.reads, platform).toBe(0);
        expect(clipboard.reads, platform).toBe(2);

        // By voice there is no clipboard to hand over: the IDE alone is offered, and nothing is read.
        const busReads = rig.selection.reads;
        await desktop.voice.capture(null);
        expect(daemon.captures()[2], platform).toEqual({ ideOnly: true });
        expect(rig.views().at(-1)?.notice, platform).toBe(IDE_ONLY_SAID);
        expect(rig.views().at(-1)?.awaitingCopy, platform).toBe(false);
        expect(rig.selection.reads, platform).toBe(busReads);
        expect(rig.clip.reads, platform).toBe(0);
        expect(clipboard.reads, platform).toBe(2);
      }

      // On Linux the daemon reads Klipper: the desktop's clipboard is never read.
      const rig = wiringRig();
      const daemon = inProcess(rig.wiring);
      let reads = 0;
      const desktop = new TheseTwoDesktop(
        desktopDeps({
          call: daemon.call,
          readClipboard: async () => {
            reads += 1;
            return "never";
          },
        }),
      );
      await desktop.pressMark();
      await desktop.pressMark();
      await desktop.voice.capture(null);
      expect(daemon.captures()).toEqual([{}, {}, {}]);
      expect(reads).toBe(0);
    },
    testLimit(20_000),
  );
});
