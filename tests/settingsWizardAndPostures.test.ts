import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import {
  detectActivePosture,
  POSTURE_PRESETS,
  type SettingsPatch,
  type SettingsView,
} from "../src/shared/settings.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * Set-up and the posture presets (CLM-07), from the Settings page to the settings file: the
 * real `settings.html` and its real scripts, the real Settings IPC, and a real `ConfigStore`
 * on a temp folder (`tests/helpers/rendererHarness.ts`).
 */

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

describe("Setup wizard and posture presets, Settings page to settings file (CLM-07)", () => {
  it("opens the setup wizard while onboarding is incomplete, walks its four steps, and Finish saves onboardingComplete through Settings IPC", async () => {
    const settings = await openSettingsPage({ install: "new" });
    page = settings;
    const firstView = settings.controller.settingsView();
    expect(firstView.onboardingComplete).toBe(false);
    expect(settings.isShown("onboarding-wizard")).toBe(true);
    expect(settings.text("wiz-step-indicator")).toBe("Step 1 of 4");
    expect(settings.text("wiz-hw-summary")).toContain("Test GPU");
    expect(settings.text("wiz-disk-status")).toMatch(/space: .+ free$/);
    expect(settings.calls("settings:disk-space").length).toBeGreaterThan(0);

    const goTo = (step: number): void => {
      settings.click("wiz-next");
      expect(settings.text("wiz-step-indicator")).toBe(`Step ${step} of 4`);
      for (let i = 1; i <= 4; i += 1) {
        expect(settings.isShown(`wiz-step-${i}`), `step ${i} on step ${step}`).toBe(i === step);
      }
    };

    // Step 2: her look, and what she calls the user.
    goTo(2);
    settings.fill("wiz-user-address", "Sam");
    await settings.settle();
    expect(settings.config.value.character.userAddress).toBe("Sam");

    // Step 3: the language chosen here is saved, and so is the wake word switch.
    goTo(3);
    const codes = [...settings.select("wiz-language").options].map((option) => option.value);
    expect(codes).toEqual(firstView.languages.map((language) => language.code));
    const otherLanguage = codes.find((code) => code !== firstView.language);
    if (!otherLanguage) throw new Error("Only one language on offer");
    settings.choose("wiz-language", otherLanguage);
    await settings.settle();
    expect(settings.config.value.language).toBe(otherLanguage);
    settings.setChecked("wiz-always-listening", !firstView.alwaysListening);
    await settings.settle();
    expect(settings.controller.settingsView().alwaysListening).toBe(!firstView.alwaysListening);
    // The optional local helpers are listed, each with a button of its own.
    settings.query("#wiz-helpers").setAttribute("open", "");
    expect(
      settings
        .queryAll("#wiz-bootstrap-list .wiz-service-row strong")
        .map((name) => settings.text(name)),
    ).toEqual([
      "Reading text on the screen, quickly",
      "An entry in the menu of your desktop",
      "Working in your browser",
      "More voices",
    ]);

    // Step 4 runs the static policy audit through the main process.
    goTo(4);
    await settings.settle();
    expect(settings.text("wiz-audit-badge")).toMatch(/^(?:Checked|Look at \d+ rules?)$/);
    expect(settings.calls("settings:run-policy-audit")).toHaveLength(1);
    expect(settings.isShown("wiz-next")).toBe(false);
    settings.click("wiz-finish");
    await settings.settle();
    expect(settings.isShown("onboarding-wizard")).toBe(false);
    expect(settings.config.value.onboardingComplete).toBe(true);
    expect((await settings.savedConfig())["onboardingComplete"]).toBe(true);

    // The next time Settings is opened, the finished set-up stays closed.
    await settings.close();
    const later = await openSettingsPage();
    page = later;
    expect(later.isShown("onboarding-wizard")).toBe(false);
  }, 60_000);

  it("applies each one-click posture preset from its Settings button through Settings IPC and shows it as active", async () => {
    const settings = await openSettingsPage();
    page = settings;
    const buttons = settings.queryAll(".posture-btn[data-posture]");
    expect(buttons.map((button) => button.getAttribute("data-posture"))).toEqual(
      POSTURE_PRESETS.map((preset) => preset.id),
    );
    for (const preset of POSTURE_PRESETS) {
      const button = settings.query(`.posture-btn[data-posture="${preset.id}"]`);
      settings.click(button);
      await settings.settle();
      expect(settings.text("posture-active-label")).toBe(`Active: ${preset.label}`);
      expect(settings.calls("settings:save").at(-1)?.args).toEqual([preset.patch]);
      for (const other of buttons) {
        const on = other === button;
        expect(other.getAttribute("aria-pressed"), other.textContent ?? "").toBe(String(on));
        expect(other.classList.contains("is-active")).toBe(on);
      }
      // What Settings now reports, and what the settings file on disk holds, is that posture.
      const view = settings.controller.settingsView();
      expect(detectActivePosture(view)).toBe(preset.id);
      const pick = (src: SettingsPatch | SettingsView): Record<string, unknown> => ({
        handsOff: src.handsOff,
        watch: src.watch,
        hearPc: src.hearPc,
        readNotices: src.readNotices,
        workInPrograms: src.workInPrograms,
      });
      expect(pick(view)).toEqual(pick(preset.patch));
      const onDisk = new ConfigStore(join(settings.dataDir, "config.json"));
      await onDisk.load();
      expect(onDisk.value.handsOff).toBe(preset.patch.handsOff);
      expect(onDisk.value.sight.watch).toBe(preset.patch.watch);
    }
    expect(settings.stamp().text).toBe(`Set to "${POSTURE_PRESETS.at(-1)?.label ?? ""}"`);
  }, 60_000);
});
