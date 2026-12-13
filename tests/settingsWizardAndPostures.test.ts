import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The setup wizard and the posture presets (CLM-07), from the Settings page's own code to the
 * settings file: the renderer modules (`onboarding.ts`, `searchAndPresets.ts`) run against the
 * elements of the real `settings.html`, and every call they make to the main process goes to
 * the real Settings IPC handlers (`createSettingsController`) with a real `ConfigStore`.
 *
 * The repo has no DOM library, so the page is a small stand-in built from `settings.html`:
 * each `id` becomes an element of its tag with the HTML's `hidden` state, and the posture
 * buttons keep their `data-posture`. Only the hardware probe is stubbed (it would read this
 * machine's GPU); `settings:hardware-profile` is not part of these claims.
 */

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => ({
  invokeHandlers: new Map<string, IpcHandler>(),
  mockWebContents: {
    id: 77,
    send: () => undefined,
    setWindowOpenHandler: () => undefined,
    on: () => undefined,
  },
}));

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {}
    once(): void {}
    on(): void {}
    show(): void {}
    focus(): void {}
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-test",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: () => undefined,
    },
    shell: { showItemInFolder: () => undefined },
  };
});

import { ConfigStore } from "../src/core/config.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import {
  detectActivePosture,
  POSTURE_PRESETS,
  type SettingsPatch,
  type SettingsView,
} from "../src/shared/settings.ts";

const ROOT = join(import.meta.dirname, "..");
const SETTINGS_HTML = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");

// --- A stand-in for the Settings page, built from settings.html -----------------------------

type Listener = (event: FakeEvent) => void;
interface FakeEvent {
  type: string;
  target: FakeElement;
  currentTarget: FakeElement;
  key?: string;
  preventDefault(): void;
}

class FakeClassList {
  private readonly names = new Set<string>();
  constructor(initial = "") {
    for (const name of initial.split(/\s+/)) if (name) this.names.add(name);
  }
  add(...names: string[]): void {
    for (const name of names) this.names.add(name);
  }
  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.names.has(name);
    if (on) this.names.add(name);
    else this.names.delete(name);
    return on;
  }
  contains(name: string): boolean {
    return this.names.has(name);
  }
  toString(): string {
    return [...this.names].join(" ");
  }
}

class FakeElement {
  id = "";
  hidden = false;
  disabled = false;
  checked = false;
  textContent: string | null = "";
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  private readonly attrs = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();
  private ownValue = "";
  readonly tagName: string;

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(value: string) {
    this.classList = new FakeClassList(value);
  }
  get value(): string {
    return this.ownValue;
  }
  set value(next: string) {
    this.ownValue = next;
  }
  get options(): FakeElement[] {
    return this.children.filter((child) => child.tagName === "OPTION");
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [...nodes];
  }
  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  focus(): void {}
  click(): void {
    if (!this.disabled) this.fire("click");
  }
  fire(type: string): void {
    const event: FakeEvent = { type, target: this, currentTarget: this, preventDefault: () => {} };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

interface FakePage {
  byId(id: string): FakeElement;
  postureButtons: FakeElement[];
}

function installSettingsPage(bridge: Record<string, unknown>): FakePage {
  const elements = new Map<string, FakeElement>();
  for (const match of SETTINGS_HTML.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)(\s[^>]*?)?>/g)) {
    const tag = (match[1] ?? "").toUpperCase();
    const attrs = match[2] ?? "";
    const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
    if (!id || elements.has(id)) continue;
    const el = new FakeElement(tag);
    el.id = id;
    el.hidden = /\shidden(?=[\s/>]|$)/.test(attrs);
    el.className = /\sclass="([^"]*)"/.exec(attrs)?.[1] ?? "";
    elements.set(id, el);
  }
  const postureButtons: FakeElement[] = [];
  for (const match of SETTINGS_HTML.matchAll(/<button\s[^>]*class="posture-btn"[^>]*>/g)) {
    const posture = /data-posture="([^"]+)"/.exec(match[0])?.[1];
    if (!posture) continue;
    const btn = new FakeElement("BUTTON");
    btn.className = "posture-btn";
    btn.dataset["posture"] = posture;
    btn.setAttribute("aria-pressed", /aria-pressed="([^"]+)"/.exec(match[0])?.[1] ?? "false");
    postureButtons.push(btn);
  }
  const document = {
    body: new FakeElement("BODY"),
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
    querySelectorAll: (selector: string) =>
      selector === ".posture-btn[data-posture]" ? postureButtons : [],
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", {
    aichanSettings: bridge,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  });
  return {
    byId: (id) => {
      const el = elements.get(id);
      if (!el) throw new Error(`settings.html has no #${id}`);
      return el;
    },
    postureButtons,
  };
}

interface OnboardingModule {
  showOnboarding(view: SettingsView): void;
  wireOnboarding(
    onView: (view: SettingsView) => void,
    savePatch: (patch: SettingsPatch) => Promise<boolean>,
  ): void;
}
interface PresetsModule {
  showPosture(view: SettingsView): void;
  wireSearchAndPresets(savePatch: (patch: SettingsPatch) => Promise<boolean>): void;
}

async function importRenderer<T>(rel: string): Promise<T> {
  // A computed specifier keeps the DOM-typed renderer code out of the Node type check.
  const specifier = join(ROOT, rel);
  return (await import(/* @vite-ignore */ specifier)) as T;
}

// --- The real Settings IPC ------------------------------------------------------------------

const cleanups: (() => Promise<void>)[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  invokeHandlers.clear();
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function startSettingsIpc(): Promise<{
  config: ConfigStore;
  configFile: string;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  settled: () => Promise<void>;
  bridge: Record<string, unknown>;
  calls: string[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-wizard-ipc-"));
  process.env["ASTRA_NAVI_DATA_DIR"] = dir;
  const configFile = join(dir, "config.json");
  const config = new ConfigStore(configFile);
  // Every Settings IPC call still running. A save writes the settings file durably first, and
  // on a slow disk that takes longer than any fixed wait: the tests wait for the calls instead.
  const inFlight = new Set<Promise<unknown>>();
  /** Resolves once no Settings IPC call is running and the page has taken in every answer. */
  const settled = async (): Promise<void> => {
    do {
      await Promise.allSettled([...inFlight]);
      // The page acts on an answer after it arrives, and may make another call then.
      await new Promise((resolveTurn) => setImmediate(resolveTurn));
    } while (inFlight.size > 0);
  };
  // A call or a write that outlived a failed test must not have its folder removed under it.
  cleanups.push(async () => {
    await settled();
    await config.whenSaved();
    await rm(dir, { recursive: true, force: true });
  });
  await config.load();
  const memory = new MemoryStore(join(dir, "memory.json"));
  await memory.load();
  const controller = createSettingsController({
    appOrigin: "app://astra-navi",
    config,
    engine: () => null,
    memoryStore: () => memory,
    archive: () => null,
    traces: new TraceKeeper(10),
    noticeWatch: () => null,
    initiative: () => null,
    reach: () => null,
    searchBudget: () => null,
    designedVoices: () => [],
    fullVoiceReady: () => false,
    createVoice: async () => undefined,
    chooseBrain: () => undefined,
    chooseLean: () => undefined,
    // As main/index.ts's chooseLanguage records it (the rest reloads her voice and prompt).
    chooseLanguage: (language) => {
      void config.update({ language });
    },
    chooseVoice: () => undefined,
    // What main/index.ts's setHandsOff does to the settings file (the rest stops running work).
    setHandsOff: async (off: boolean) => {
      await config.update({ handsOff: off });
    },
    forgetConversations: async () => undefined,
    showLearned: async () => undefined,
    showActions: async () => undefined,
    showSelfCheck: async () => undefined,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
  controller.openSettings();
  controller.registerSettingsIpc();

  const calls: string[] = [];
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
    const call = (async () => {
      const handler = invokeHandlers.get(channel);
      if (!handler) throw new Error(`No IPC handler for ${channel}`);
      calls.push(channel);
      return handler({ sender: mockWebContents }, ...args);
    })();
    inFlight.add(call);
    void call.then(
      () => inFlight.delete(call),
      () => inFlight.delete(call),
    );
    return call;
  };
  // The preload bridge's methods, each sent to the channel the real preload uses.
  const bridge: Record<string, unknown> = {
    load: () => invoke("settings:load"),
    save: (patch: SettingsPatch) => invoke("settings:save", patch),
    checkDiskSpace: (tier: string) => invoke("settings:disk-space", tier),
    downloadStatus: () => invoke("settings:download-status"),
    runPolicyAudit: () => invoke("settings:run-policy-audit"),
    hardwareProfile: async () => ({
      gpuName: "Test GPU",
      freeVramGb: 7,
      totalVramGb: 8,
      memoryBandwidthGbps: null,
      systemRamGb: 16,
      cpuThreads: 8,
      recommendedTier: "standard",
      reason: "8 GB card: Standard fits.",
    }),
    onDownloadProgress: () => undefined,
  };
  return { config, configFile, invoke, settled, bridge, calls };
}

describe("Setup wizard and posture presets, Settings page to settings file (CLM-07)", () => {
  it("opens the setup wizard while onboarding is incomplete, walks its four steps, and Finish saves onboardingComplete through Settings IPC", async () => {
    const { config, invoke, settled, bridge, calls } = await startSettingsIpc();
    const page = installSettingsPage(bridge);
    const onboarding = await importRenderer<OnboardingModule>(
      "src/renderer/src/settings/onboarding.ts",
    );
    const show = (view: SettingsView): void => onboarding.showOnboarding(view);
    const save = async (patch: SettingsPatch): Promise<boolean> => {
      show((await invoke("settings:save", patch)) as SettingsView);
      return true;
    };
    onboarding.wireOnboarding(show, save);

    const wizard = page.byId("onboarding-wizard");
    expect(wizard.hidden).toBe(true); // hidden in the HTML until the view says otherwise

    const firstView = (await invoke("settings:load")) as SettingsView;
    expect(firstView.onboardingComplete).toBe(false);
    show(firstView);
    expect(wizard.hidden).toBe(false);
    expect(page.byId("wiz-step-indicator").textContent).toBe("Step 1 of 4");
    expect(page.byId("wiz-step-1").hidden).toBe(false);
    await settled();
    expect(page.byId("wiz-hw-summary").textContent).toContain("Test GPU");
    expect(page.byId("wiz-disk-status").textContent).toMatch(/^Disk space: /);
    expect(calls).toContain("settings:disk-space");

    const goTo = (step: number): void => {
      page.byId("wiz-next").click();
      expect(page.byId("wiz-step-indicator").textContent).toBe(`Step ${step} of 4`);
      for (let i = 1; i <= 4; i += 1) {
        expect(page.byId(`wiz-step-${i}`).hidden, `step ${i} on step ${step}`).toBe(i !== step);
      }
    };

    // Step 2: the language chosen here is saved through Settings IPC.
    goTo(2);
    const language = page.byId("wiz-language");
    const codes = language.options.map((o) => o.value);
    expect(codes).toEqual(firstView.languages.map((l) => l.code));
    const otherLanguage = codes.find((code) => code !== firstView.language);
    if (!otherLanguage) throw new Error("Only one language on offer");
    language.value = otherLanguage;
    language.fire("change");
    await settled();
    expect(config.value.language).toBe(otherLanguage);

    // Step 3: the wake word switch is saved, and the optional local helpers are listed.
    goTo(3);
    const wake = page.byId("wiz-always-listening");
    wake.checked = !firstView.alwaysListening;
    wake.fire("change");
    await settled();
    expect(((await invoke("settings:load")) as SettingsView).alwaysListening).toBe(
      !firstView.alwaysListening,
    );
    const helpers = page
      .byId("wiz-bootstrap-list")
      .children.map((row) => row.children[0]?.children[0]?.textContent);
    expect(helpers).toEqual([
      "Fast ONNX OCR",
      "Desktop App Menu Shortcut",
      "Browser DOM Native Host",
      "Full Qwen-TTS Python Env",
    ]);

    goTo(4);
    // Step 4 runs the static policy audit through the main process.
    await settled();
    expect(page.byId("wiz-audit-badge").textContent).toMatch(/^(PASS|REVIEW) \(/);
    expect(calls).toContain("settings:run-policy-audit");
    expect(page.byId("wiz-next").hidden).toBe(true);
    expect(page.byId("wiz-finish").hidden).toBe(false);

    page.byId("wiz-finish").click();
    await settled();
    expect(wizard.hidden).toBe(true);
    expect(config.value.onboardingComplete).toBe(true);

    // The next time Settings opens, the finished wizard stays closed.
    vi.resetModules();
    const again = installSettingsPage(bridge);
    const reopened = await importRenderer<OnboardingModule>(
      "src/renderer/src/settings/onboarding.ts",
    );
    const laterView = (await invoke("settings:load")) as SettingsView;
    expect(laterView.onboardingComplete).toBe(true);
    reopened.showOnboarding(laterView);
    expect(again.byId("onboarding-wizard").hidden).toBe(true);
  });

  it("applies each one-click posture preset from its Settings button through Settings IPC and shows it as active", async () => {
    const { configFile, invoke, settled, bridge } = await startSettingsIpc();
    const page = installSettingsPage(bridge);
    const presets = await importRenderer<PresetsModule>(
      "src/renderer/src/settings/searchAndPresets.ts",
    );
    const saved: SettingsPatch[] = [];
    presets.wireSearchAndPresets(async (patch) => {
      saved.push(patch);
      presets.showPosture((await invoke("settings:save", patch)) as SettingsView);
      return true; // as the page's own save answers once the change is saved
    });

    expect(page.postureButtons.map((b) => b.dataset["posture"])).toEqual(
      POSTURE_PRESETS.map((p) => p.id),
    );
    for (const preset of POSTURE_PRESETS) {
      const button = page.postureButtons.find((b) => b.dataset["posture"] === preset.id);
      if (!button) throw new Error(`No button for ${preset.id}`);
      button.click();
      await settled();
      expect(page.byId("posture-active-label").textContent).toBe(`Active: ${preset.label}`);
      expect(saved.at(-1)).toEqual(preset.patch);
      for (const other of page.postureButtons) {
        const on = other === button;
        expect(other.getAttribute("aria-pressed"), `${other.dataset["posture"]}`).toBe(String(on));
        expect(other.classList.contains("is-active")).toBe(on);
      }
      // What Settings now reports, and what the settings file on disk holds, is that posture.
      const view = (await invoke("settings:load")) as SettingsView;
      expect(detectActivePosture(view)).toBe(preset.id);
      const pick = (src: SettingsPatch | SettingsView): Record<string, unknown> => ({
        handsOff: src.handsOff,
        watch: src.watch,
        hearPc: src.hearPc,
        readNotices: src.readNotices,
        workInPrograms: src.workInPrograms,
      });
      expect(pick(view)).toEqual(pick(preset.patch));
      const onDisk = new ConfigStore(configFile);
      await onDisk.load();
      expect(onDisk.value.handsOff).toBe(preset.patch.handsOff);
      expect(onDisk.value.sight.watch).toBe(preset.patch.watch);
    }
    expect(page.byId("saved").textContent).toBe(
      `Applied "${POSTURE_PRESETS.at(-1)?.label ?? ""}" posture`,
    );
  });
});
