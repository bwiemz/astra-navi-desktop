import { env as hfEnv } from "@huggingface/transformers";
import type { HTMLElement, HTMLInputElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bwrapForOptionalPart } from "./helpers/bwrap.ts";
import {
  openSettingsPage,
  readableFilesHolding,
  submitButton,
  type SettingsPage,
} from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Helper models" and "Plugin connections" in Settings, driven on the real page
 * (`tests/helpers/rendererHarness.ts`) with a real daemon behind it. The finer rules of both
 * (every refusal, a restart, what a plugin may reach) are in
 * `tests/settingsHelperModels.test.ts` and `tests/pluginConnectionsSettings.test.ts`; here the
 * controls are pressed where a user presses them, and what they leave on the page and on
 * disk is read.
 */

// Made up for this test; it opens nothing anywhere.
const FAKE_TOKEN = "fake-test-token-not-real-0417";

const realAllowRemoteModels = hfEnv.allowRemoteModels;
let page: SettingsPage | null = null;

afterEach(async () => {
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  const closing = page;
  page = null;
  await closing?.close();
});

describe("Settings: helper models", () => {
  it("fetches nothing until a model's own button is pressed, then keeps that yes for that model only and asks only for it", async () => {
    // As in a real install, the model library may fetch (tests/setup.ts forbids it), so a
    // fetch started without the user's yes would show among the refused requests.
    hfEnv.allowRemoteModels = true;
    const settings = await openSettingsPage({ daemon: true });
    page = settings;
    const fromHub = (): string[] =>
      settings.refusedRequests.filter((url) => /huggingface\.co|hf\.co/.test(url));
    const row = (): HTMLElement =>
      settings.query<HTMLElement>('#helper-models-list > [data-helper-model="vad"]');

    expect(settings.text(row())).toContain("Silero VAD");
    expect(settings.text(row())).toContain("Nothing is fetched until you allow it.");
    expect(Object.values(settings.config.value.helperModels)).not.toContain(true);
    expect(fromHub()).toEqual([]);

    const allow = row().querySelector("button");
    if (!allow) throw new Error("the model's row has no button");
    expect(allow.textContent).toMatch(/^Allow download \(about [\d.]+ MB from Hugging Face\)$/);
    settings.click(allow);
    await settings.until(
      () => settings.text("helper-models-note") === "Silero VAD: download allowed.",
      "the yes to be taken",
    );
    const allowed = Object.entries(settings.config.value.helperModels)
      .filter(([, yes]) => yes)
      .map(([key]) => key);
    expect(allowed).toEqual(["vad"]);
    expect((await settings.savedConfig())["helperModels"]).toMatchObject({
      vad: true,
      moonshine: false,
      recall: false,
    });
    expect(settings.calls("settings:allow-helper-model").map((call) => call.args)).toEqual([
      ["vad"],
    ]);

    // Its files are asked for (and refused here: nothing leaves this computer in a test),
    // and no other model's are.
    await settings.until(() => fromHub().length > 0, "the download to be asked for", 20_000);
    await settings.until(
      () =>
        settings.daemon?.helperModelStatus().find((model) => model.key === "vad")?.state !==
        "downloading",
      "the refused download to end",
      20_000,
    );
    expect(fromHub().filter((url) => !url.includes("onnx-community/silero-vad"))).toEqual([]);
  }, 60_000);
});

describe("Settings: plugin connections", () => {
  it("saves an address and a token from the plugin's own form, keeps the token off the page and out of every readable file, and approves nothing by saving", async (ctx) => {
    const bwrap = await bwrapForOptionalPart();
    const settings = await openSettingsPage({ daemon: true });
    page = settings;
    const PLUGIN = "home-assistant-mqtt";
    const item = (): HTMLElement =>
      settings.query<HTMLElement>(`#plugins-list > li[data-plugin="${PLUGIN}"]`);
    const form = (): HTMLElement =>
      settings.query<HTMLElement>(
        `#plugins-list > li[data-plugin="${PLUGIN}"] form[data-connection="home-assistant"]`,
      );
    const fields = (): HTMLInputElement[] => [
      ...form().querySelectorAll<HTMLInputElement>("input"),
    ];
    const badge = (): string => item().querySelector(".mcp-badge")?.textContent ?? "";
    await settings.until(
      () => settings.queryAll("#plugins-list > li").length > 0,
      "the plugins to be listed",
    );
    expect(badge()).toBe("Not approved");
    expect(settings.text(form())).toContain("Not set yet.");
    expect(fields().map((field) => field.type)).toEqual(["text", "password"]);

    // An address on this computer, and a token. Saving looks nothing up and connects nowhere.
    const [address, token] = fields();
    if (!address || !token) throw new Error("the form has no address and token fields");
    settings.fill(address, "  http://127.0.0.1:8123  ");
    settings.fill(token, FAKE_TOKEN);
    settings.click(submitButton(form()));
    // The typed token is off the page as soon as it is sent.
    expect(token.value).toBe("");
    await settings.until(() => settings.stamp().text === "Saved", "the connection to be saved");

    const [savedAddress, savedToken] = fields();
    expect(savedAddress?.value).toBe("http://127.0.0.1:8123");
    expect(savedToken?.value).toBe("");
    expect(savedToken?.placeholder).toBe("Leave empty to keep the saved one");
    expect(settings.text(form())).toContain(
      "A token is set. It is never shown; type a new one to replace it.",
    );
    expect(settings.text(form())).toMatch(/Saved Home Assistant: 127\.0\.0\.1:8123, /);
    // Saving approved nothing; what approving would allow now names the address.
    expect(badge()).toBe("Not approved");
    expect(settings.config.value.wave2.enabledPlugins).toEqual([]);
    expect(settings.text(item())).toContain("127.0.0.1:8123");

    // The token: sent once, in nothing that came back, nowhere on the page, in no file
    // anyone could read. It is sealed with her settings.
    expect(settings.calls("plugins:save-connection")).toHaveLength(1);
    expect(settings.document.documentElement.outerHTML).not.toContain(FAKE_TOKEN);
    expect(await readableFilesHolding(settings.dataDir, FAKE_TOKEN)).toEqual([]);
    expect(JSON.stringify(await settings.savedConfig())).toContain(FAKE_TOKEN);
    expect(settings.refusedRequests).toEqual([]);

    if (!bwrap.usable) {
      ctx.skip(`approving a plugin needs a bubblewrap sandbox: ${bwrap.reason}`);
      return;
    }

    // Approve what is shown: only now is the plugin on. Turn off takes it off again.
    settings.click(settings.button("Approve what is shown", item()));
    await settings.until(() => badge() === "Approved", "the approval", 20_000);
    expect(settings.stamp().text).toBe("Approved");
    expect(settings.config.value.wave2.enabledPlugins).toEqual([PLUGIN]);
    const approval = settings.calls("plugins:approve").at(-1);
    expect(approval?.args[0]).toBe(PLUGIN);
    expect(approval?.args[1]).toMatch(/^[0-9a-f]{16}$/);

    settings.click(settings.button("Turn off", item()));
    await settings.until(() => badge() === "Not approved", "the plugin to be turned off", 20_000);
    expect(settings.config.value.wave2.enabledPlugins).toEqual([]);
    expect(settings.document.documentElement.outerHTML).not.toContain(FAKE_TOKEN);
  }, 60_000);
});
