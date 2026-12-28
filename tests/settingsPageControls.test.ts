import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openSettingsPage,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { FAILURE_WORDS, FILE_WORDS } from "../src/shared/plainWords.ts";
import { detectActivePosture, POSTURE_PRESETS } from "../src/shared/settings.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The Settings page's everyday controls, each driven on the real page: the real
 * `settings.html`, the real renderer and preload, and the real Settings IPC on a temp data
 * folder (`tests/helpers/rendererHarness.ts`). Every test presses the control the user
 * presses and checks both what the page then shows and what was written to the settings file.
 */

let page: SettingsPage | null = null;
const servers: Server[] = [];

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

/** An OpenAI-compatible server on this computer that lists these models. */
async function modelServer(
  models: string[],
): Promise<{ url: string; host: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url} auth=${request.headers.authorization ?? ""}`);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, host: `127.0.0.1:${port}`, seen };
}

describe("Settings: posture presets, search and the Advanced switch", () => {
  it("does not say a posture was applied when saving it was refused", async () => {
    const settings = await open();
    const preset = POSTURE_PRESETS.at(-1);
    if (!preset) throw new Error("expected a posture preset");
    settings.failNext("settings:save", "The settings file is read-only.");
    settings.click(settings.query(`.posture-btn[data-posture="${preset.id}"]`));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "Your change was not saved: The settings file is read-only.",
      failed: true,
    });
    expect(settings.text("posture-active-label")).toBe("Active: Just with you");
    expect(settings.config.value.notices.read).toBe(false);
  });

  it("says so when the settings cannot be read as the window comes back, and leaves nothing unhandled", async () => {
    const settings = await open();
    const page = settings.window;
    settings.failNext("settings:load", "Her data is locked.");
    page.dispatchEvent(new page.Event("focus"));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Her data is locked.", failed: true });
    expect(settings.strayErrors).toEqual([]);

    // The next time it can be read, the page is drawn from it as before.
    page.dispatchEvent(new page.Event("focus"));
    await settings.settle();
    expect(settings.strayErrors).toEqual([]);
    expect(settings.input("keepConversations").checked).toBe(
      settings.config.value.keepConversations,
    );
  });

  it("says a change was refused even when the page cannot be read again afterwards", async () => {
    const settings = await open();
    const before = settings.config.value.keepConversations;
    settings.failNext("settings:save", "The settings file is read-only.");
    settings.failNext("settings:load", "The settings could not be read.");
    settings.setChecked("keepConversations", !before);
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "Your change was not saved: The settings file is read-only.",
      failed: true,
    });
    expect(settings.config.value.keepConversations).toBe(before);
    // Nothing was left unhandled, and the next change goes through.
    expect(settings.strayErrors).toEqual([]);
    settings.setChecked("keepConversations", !settings.input("keepConversations").checked);
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Saved", failed: false });
  });

  it("says a machine's error in plain words, with one button that tries the same change again", async () => {
    const settings = await open();
    const before = settings.config.value.keepConversations;
    // A reason that is a sentence already is shown as it is, with no button.
    settings.failNext("settings:save", "The settings file is read-only.");
    settings.setChecked("keepConversations", !before);
    await settings.settle();
    expect(settings.isShown("saved-again")).toBe(false);

    settings.failNext("settings:save", "EACCES: permission denied, open '/x/config.json'");
    settings.setChecked("keepConversations", !before);
    await settings.settle();
    expect(settings.stamp().failed).toBe(true);
    // One sentence that says it was not saved; the machine's own words wait behind a fold.
    expect(settings.stamp().text).toBe(
      "Your change was not saved: this PC does not let her use one of her files.",
    );
    const words = settings.query(".toast .machine-words > p");
    expect(settings.isShown(words)).toBe(false);
    settings.query(".toast .machine-words").setAttribute("open", "");
    expect(settings.text(words)).toBe(
      "EACCES: permission denied, open '/x/config.json'",
    );
    expect(settings.config.value.keepConversations).toBe(before);
    expect(settings.text("saved-again")).toBe("Try again");

    settings.click("saved-again");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Saved", failed: false });
    expect(settings.config.value.keepConversations).toBe(!before);
    expect(settings.input("keepConversations").checked).toBe(!before);
    expect(settings.isShown("saved-again")).toBe(false);
    expect(settings.queryAll(".machine-words")).toEqual([]);
  });

  it.each([
    ["ENOSPC: no space left on device, write", FILE_WORDS.full.sentence],
    ["EROFS: read-only file system, open '/x/config.json'", FILE_WORDS.refused.sentence],
    ["EBUSY: resource busy or locked, rename 'config.tmp'", FILE_WORDS.busy.sentence],
    ["EIO: i/o error, write", FAILURE_WORDS.other.sentence],
  ])("says which problem a file had: %s", async (machine, sentence) => {
    const settings = await open();
    settings.failNext("settings:save", machine);
    settings.setChecked("keepConversations", !settings.config.value.keepConversations);
    await settings.settle();
    const { text, failed } = settings.stamp();
    expect(failed).toBe(true);
    expect(text.toLowerCase()).toBe(`your change was not saved: ${sentence}`.toLowerCase());
    expect(settings.query(".toast .machine-words > p").textContent).toBe(machine);
    expect(settings.text("saved-again")).toBe("Try again");
  });

  it("applies each posture preset from its button, marks it active, and saves what it sets", async () => {
    const settings = await open();
    expect(settings.text("posture-active-label")).toBe("Active: Just with you");

    for (const preset of POSTURE_PRESETS) {
      const button = settings.query(`.posture-btn[data-posture="${preset.id}"]`);
      settings.click(button);
      await settings.settle();

      expect(settings.text("posture-active-label")).toBe(`Active: ${preset.label}`);
      expect(settings.stamp()).toMatchObject({
        text: `Set to "${preset.label}"`,
        failed: false,
      });
      const pressed = settings
        .queryAll(".posture-btn[data-posture]")
        .filter((each) => each.getAttribute("aria-pressed") === "true")
        .map((each) => each.getAttribute("data-posture"));
      expect(pressed).toEqual([preset.id]);
      expect(button.classList.contains("is-active")).toBe(true);
      expect(detectActivePosture(settings.controller.settingsView())).toBe(preset.id);
    }

    // "At the controls" is the last one: its switches are on the page and in the file.
    expect(settings.input("workInPrograms").checked).toBe(true);
    expect(settings.input("readNotices").checked).toBe(true);
    expect(settings.config.value.notices.read).toBe(true);
    const saved = (await settings.savedConfig()) as {
      notices: { read: boolean };
      handsOff: boolean;
    };
    expect(saved.notices.read).toBe(true);
    expect(saved.handsOff).toBe(false);

    // Changing one of a preset's switches by hand is no longer that preset.
    settings.setChecked("readNotices", false);
    await settings.settle();
    expect(settings.text("posture-active-label")).toBe("Active: Custom");
    expect(settings.queryAll('.posture-btn[aria-pressed="true"]')).toEqual([]);
  });

  it("applies Companion: handsOff stays false, and every watcher and listener off", async () => {
    const settings = await open({
      seed: async ({ config }) => {
        await config.update({ sight: { ...config.value.sight, watch: true }, handsOff: true });
      },
    });
    expect(settings.input("watch").checked).toBe(true);
    expect(settings.input("handsOff").checked).toBe(true);

    settings.click(settings.query('.posture-btn[data-posture="companion"]'));
    await settings.settle();

    expect(settings.input("handsOff").checked).toBe(false);
    expect(settings.input("watch").checked).toBe(false);
    expect(settings.input("station").checked).toBe(false);
    for (const id of ["localapi", "mcp", "a2a", "wyoming"]) {
      expect(settings.input(`listener-${id}-enabled`).checked, id).toBe(false);
    }
    expect(settings.config.value.handsOff).toBe(false);
    expect(settings.config.value.sight.watch).toBe(false);
    expect(settings.config.value.tier10.signedPlugins).toBe(false);
  });

  it("shows the advanced pages only once Advanced is switched on, and remembers the switch", async () => {
    const settings = await open({ show: "one-page" });
    expect(settings.document.body.getAttribute("data-advanced")).toBe("false");
    expect(settings.isShown("cc-tab-developer")).toBe(false);

    settings.setChecked("advancedSettings", true);
    await settings.settle();

    expect(settings.document.body.getAttribute("data-advanced")).toBe("true");
    settings.click("cc-tab-developer");
    expect(settings.isShown("traces-block")).toBe(true);
    expect(settings.isShown("keepTraces")).toBe(true);
    expect(settings.config.value.advancedSettings).toBe(true);
    expect((await settings.savedConfig())["advancedSettings"]).toBe(true);
  });
});

describe("Settings: voice, senses and search keys", () => {
  it("saves each plain switch from its own checkbox and shows it switched", async () => {
    const settings = await open();
    settings.setChecked("advancedSettings", true);
    await settings.settle();

    const read: Record<string, () => boolean> = {
      lookWithoutAsking: () => settings.config.value.sight.withoutAsking,
      watch: () => settings.config.value.sight.watch,
      hearPc: () => settings.config.value.hearing.pcAudio,
      readNotices: () => settings.config.value.notices.read,
      webcamPresence: () => settings.config.value.webcamPresence,
      hologramMode: () => settings.config.value.hologramMode,
      windowPerching: () => settings.config.value.windowPerching,
      goWhereSheWorks: () => settings.config.value.goWhereSheWorks,
      workInPrograms: () => settings.config.value.hands.inPrograms,
      handsOff: () => settings.config.value.handsOff,
      doNotDisturb: () => settings.config.value.doNotDisturb,
      morningBriefing: () => settings.config.value.morningBriefing,
      yieldToGames: () => settings.config.value.yieldToGames,
      quietInGames: () => settings.config.value.quietInGames,
      leanMemory: () => settings.config.value.leanMemory,
      fittingTools: () => settings.config.value.fittingTools,
      keepTraces: () => settings.config.value.keepTraces,
      lowPowerStage: () => settings.config.value.lowPowerStage,
      stageFullFrameRate: () => settings.config.value.stageFullFrameRate,
      keepConversations: () => settings.config.value.keepConversations,
    };
    for (const [id, saved] of Object.entries(read)) {
      const before = saved();
      expect(settings.input(id).checked, `#${id} shows what is saved`).toBe(before);
      settings.click(id);
      await settings.settle();
      expect(saved(), `#${id} saved`).toBe(!before);
      expect(settings.input(id).checked, `#${id} shown`).toBe(!before);
      expect(settings.stamp(), `#${id} stamp`).toMatchObject({ text: "Saved", failed: false });
    }
  });

  it("has 'Go where she works' on by default, and clearing it keeps her home", async () => {
    const settings = await open();
    const box = settings.input("goWhereSheWorks");
    expect(settings.isShown(box)).toBe(true);
    expect(box.closest("label")?.textContent).toContain("She goes to the window she works in");
    expect(box.checked).toBe(true);

    settings.click(box);
    await settings.settle();
    expect(settings.calls("settings:save").at(-1)?.args[0]).toEqual({ goWhereSheWorks: false });
    expect(settings.config.value.goWhereSheWorks).toBe(false);
    expect((await settings.savedConfig())["goWhereSheWorks"]).toBe(false);
    expect(box.checked).toBe(false);
  });

  it("has 'Full frame rate on any refresh rate' off by default, under Technical details", async () => {
    let stageTold = 0;
    const settings = await open({
      deps: () => ({
        applyStageOptions: () => {
          stageTold += 1;
        },
      }),
    });
    const box = settings.input("stageFullFrameRate");
    expect(settings.isShown(box)).toBe(true);
    const row = box.closest("label");
    expect(row?.textContent).toContain("Full frame rate on any refresh rate");
    expect(row?.textContent).toContain("Off while she uses less power");
    expect(box.checked).toBe(false);
    expect(settings.config.value.stageFullFrameRate).toBe(false);

    settings.click(box);
    await settings.settle();
    expect(settings.calls("settings:save").at(-1)?.args[0]).toEqual({ stageFullFrameRate: true });
    expect((await settings.savedConfig())["stageFullFrameRate"]).toBe(true);
    expect(stageTold).toBe(1);

    // Low power on keeps the choice: the box stays enabled and checked.
    settings.click("lowPowerStage");
    await settings.settle();
    expect(box.disabled).toBe(false);
    expect(box.checked).toBe(true);
  });

  it("ties the wake word to always listening, and keeps the names she answers to", async () => {
    const settings = await open();
    expect(settings.input("alwaysListening").checked).toBe(false);
    expect(settings.input("needsName").disabled).toBe(false);

    settings.setChecked("alwaysListening", true);
    await settings.settle();
    expect(settings.config.value.voice.alwaysListening).toBe(true);
    // Always listening means she waits for her name: the second switch is on and locked.
    expect(settings.input("needsName").checked).toBe(true);
    expect(settings.input("needsName").disabled).toBe(true);
    expect(() => settings.click("needsName")).toThrow(/disabled/);

    settings.fill("otherNames", "Navi, A, Astra-chan");
    await settings.settle();
    // A single Latin letter is not a name she can be called by.
    expect(settings.config.value.voice.otherNames).toEqual(["Navi", "Astra-chan"]);
    expect(settings.input("otherNames").value).toBe("Navi, Astra-chan");

    settings.choose("speak", "never");
    await settings.settle();
    expect(settings.config.value.voice.speak).toBe("never");

    const speed = settings.input("speed");
    speed.value = "1.25";
    settings.fire(speed, "input");
    expect(settings.text("speed-shown")).toBe("1.25×");
    settings.fire(speed, "change");
    await settings.settle();
    expect(settings.config.value.voice.speed).toBe(1.25);
  });

  it("takes a search address and a Brave key without ever showing the key again", async () => {
    const settings = await open();
    expect(settings.isShown("brave-limit-row")).toBe(false);

    settings.fill("searxngUrl", "not a web address");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "Your change was not saved: That is not a web address. It should look like http://localhost:8888",
      failed: true,
    });
    expect(settings.config.value.search.searxngUrl).toBeNull();
    expect(settings.input("searxngUrl").value).toBe("");

    settings.fill("searxngUrl", "http://localhost:8888");
    await settings.settle();
    expect(settings.config.value.search.searxngUrl).toBe("http://localhost:8888");

    settings.fill("braveApiKey", "BSA-fake-test-key-000");
    await settings.settle();
    expect(settings.config.value.search.braveApiKey).toBe("BSA-fake-test-key-000");
    expect(settings.input("braveApiKey").value).toBe("");
    expect(settings.input("braveApiKey").placeholder).toBe(
      "A key is set. Type a new one to replace it.",
    );
    expect(settings.document.body.innerHTML).not.toContain("BSA-fake-test-key-000");
    expect(settings.isShown("brave-limit-row")).toBe(true);

    // An emptied or mistyped limit must not become 0, which means "no limit".
    const before = settings.config.value.search.braveMonthlyLimit;
    settings.fill("braveMonthlyLimit", "");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "Type a number from 0 to 1,000,000. 0 means no limit.",
      failed: true,
    });
    expect(settings.config.value.search.braveMonthlyLimit).toBe(before);
    expect(settings.input("braveMonthlyLimit").value).toBe(String(before));

    settings.fill("braveMonthlyLimit", "250");
    await settings.settle();
    expect(settings.config.value.search.braveMonthlyLimit).toBe(250);
    expect(settings.text("brave-used")).toContain("0 used this month.");
  });
});

describe("Settings: where her thinking runs (inference server)", () => {
  it("says inference is local by default, and shows the server fields only for an OpenAI-compatible server", async () => {
    const settings = await open();
    expect(settings.text("inf-locality-badge")).toBe("100% Local on this PC");
    expect(settings.text("inf-locality-note")).toBe(
      "Built-in local GGUF inference. Prompts never leave this computer.",
    );
    expect(settings.isShown("inf-remote-group")).toBe(false);
    expect(settings.isShown("local-brain-row")).toBe(true);

    settings.choose("inf-provider", "openai-compatible");
    await settings.settle();

    expect(settings.config.value.inference.provider).toBe("openai-compatible");
    expect(settings.isShown("inf-remote-group")).toBe(true);
    expect(settings.isShown("local-brain-row")).toBe(false);
    // The preset's own address is filled in: a server on this computer.
    const url = settings.input("inf-baseUrl").value;
    expect(new URL(url).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(settings.config.value.inference.baseUrl).toBe(url);
    expect(settings.text("inf-locality-badge")).toMatch(/^Local Server · /);
    expect(settings.text("inf-locality-note")).toBe(
      "Loopback server on this computer. Prompts stay on this machine.",
    );
  });

  it("tests a server on this computer from the button, lists its models and saves the first", async () => {
    const server = await modelServer(["tiny-test-model", "second-test-model"]);
    const settings = await open();
    settings.choose("inf-provider", "openai-compatible");
    await settings.settle();
    settings.fill("inf-baseUrl", server.url);
    settings.fill("inf-model", "");
    await settings.settle();

    settings.click("inf-test");
    expect(settings.buttonById("inf-test").disabled).toBe(true);
    expect(settings.text("inf-test-status")).toBe("Probing /models…");
    await settings.settle();

    expect(settings.text("inf-test-status")).toBe(
      `Connected (local (${server.host})) · 2 models found.`,
    );
    expect(settings.buttonById("inf-test").disabled).toBe(false);
    expect(settings.isShown("inf-discovered-models")).toBe(true);
    expect([...settings.select("inf-discovered-models").options].map((o) => o.value)).toEqual([
      "tiny-test-model",
      "second-test-model",
    ]);
    expect(settings.input("inf-model").value).toBe("tiny-test-model");
    expect(settings.config.value.inference).toMatchObject({
      provider: "openai-compatible",
      baseUrl: server.url,
      model: "tiny-test-model",
    });
    expect(server.seen).toEqual(["GET /v1/models auth="]);

    settings.choose("inf-discovered-models", "second-test-model");
    await settings.settle();
    expect(settings.input("inf-model").value).toBe("second-test-model");
    expect(settings.config.value.inference.model).toBe("second-test-model");
  });

  it("sends a typed API key to the server being tested, keeps a saved one off the page, and drops it when the address moves", async () => {
    const server = await modelServer(["tiny-test-model"]);
    const settings = await open();
    settings.choose("inf-provider", "openai-compatible");
    await settings.settle();
    settings.fill("inf-baseUrl", server.url);
    await settings.settle();

    settings.fill("inf-apiKey", "sk-fake-test-key-111");
    await settings.settle();
    expect(settings.config.value.inference.apiKey).toBe("sk-fake-test-key-111");
    expect(settings.input("inf-apiKey").value).toBe("");
    expect(settings.text("inf-apiKey-note")).toBe(
      "Key is stored locally and never echoed back. Clear the field and press Enter to remove.",
    );
    expect(settings.document.body.innerHTML).not.toContain("sk-fake-test-key-111");

    // The saved key goes with a test of the address it was saved for.
    settings.click("inf-test");
    await settings.settle();
    expect(server.seen.at(-1)).toBe("GET /v1/models auth=Bearer sk-fake-test-key-111");

    // Another server must never be sent the first one's key.
    const other = await modelServer(["other-model"]);
    settings.fill("inf-baseUrl", other.url);
    await settings.settle();
    expect(settings.config.value.inference.apiKey).toBe("");
    expect(settings.text("inf-apiKey-note")).toBe("");
    settings.click("inf-test");
    await settings.settle();
    expect(other.seen.at(-1)).toBe("GET /v1/models auth=");
  });

  it("warns on the page when the address leaves this computer, without contacting it", async () => {
    const settings = await open();
    settings.choose("inf-provider", "openai-compatible");
    await settings.settle();

    settings.fill("inf-baseUrl", "http://10.11.12.13:1234/v1");
    await settings.settle();
    expect(settings.text("inf-locality-badge")).toBe("Leaves this PC · LAN (10.11.12.13:1234)");
    expect(settings.text("inf-locality-note")).toBe(
      "Prompts and tool context are sent to this server on your local network. Shown in the companion window.",
    );
    expect(settings.byId("inf-locality-badge").className).toBe("mcp-badge mcp-badge-err");

    settings.fill("inf-baseUrl", "https://api.example.test/v1");
    await settings.settle();
    expect(settings.text("inf-locality-badge")).toBe(
      "Leaves this PC · External (api.example.test)",
    );
    expect(settings.text("inf-locality-note")).toContain(
      "Prompts leave your local network and are sent to an external server.",
    );
    // Saving an address asks nothing of it.
    expect(settings.refusedRequests).toEqual([]);

    // Pressing Test does try it; the test's own guard turns that away, and the page says so.
    settings.click("inf-test");
    await settings.settle();
    expect(settings.refusedRequests).toEqual(["https://api.example.test/v1/models"]);
    expect(settings.stamp()).toMatchObject({ text: "Connection failed", failed: true });
    expect(settings.text("inf-test-status")).not.toBe("Probing /models…");
    expect(settings.isShown("inf-discovered-models")).toBe(false);
    expect(settings.buttonById("inf-test").disabled).toBe(false);
  });

  it("asks for an address before testing one", async () => {
    const settings = await open();
    settings.choose("inf-provider", "openai-compatible");
    await settings.settle();
    settings.fill("inf-baseUrl", "");
    await settings.settle();

    settings.click("inf-test");
    await settings.settle();
    expect(settings.text("inf-test-status")).toBe("Enter a server URL first.");
    expect(settings.calls("settings:test-inference")).toEqual([]);
  });
});
