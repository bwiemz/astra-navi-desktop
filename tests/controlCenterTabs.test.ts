import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = resolve(import.meta.dirname, "..");
const SETTINGS_HTML = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");

interface ControlCenterTabsModule {
  CONTROL_CENTER_TABS: readonly { id: string }[];
  SECTION_TO_CONTROL_TAB: Readonly<Record<string, string>>;
  resolveTabForSection(sectionId: string): string | null;
}

async function importControlCenterTabs(): Promise<ControlCenterTabsModule> {
  // Computed specifier keeps DOM-typed renderer code out of tsconfig.node.json.
  const specifier = join(ROOT, "src/renderer/src/settings/controlCenterTabs.ts");
  return (await import(/* @vite-ignore */ specifier)) as ControlCenterTabsModule;
}

let page: SettingsPage | null = null;

async function open(): Promise<SettingsPage> {
  page = await openSettingsPage();
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

describe("Unified 6-Tab Control Center navigation, mount anchors & cross-tab search", () => {
  it("defines all 6 Control Center tabs, preserves required HTML invariants, and exposes all mount anchors", async () => {
    const { CONTROL_CENTER_TABS, resolveTabForSection, SECTION_TO_CONTROL_TAB } =
      await importControlCenterTabs();
    expect(CONTROL_CENTER_TABS.map((t) => t.id)).toEqual([
      "companion",
      "brain",
      "memory",
      "devices",
      "safety",
      "developer",
    ]);
    expect(resolveTabForSection("sec-character")).toBe("companion");
    expect(resolveTabForSection("sec-mind")).toBe("brain");
    expect(resolveTabForSection("sec-memory")).toBe("memory");
    expect(resolveTabForSection("sec-devices")).toBe("devices");
    expect(resolveTabForSection("sec-plugins")).toBe("safety");
    expect(resolveTabForSection("sec-developer")).toBe("developer");
    expect(Object.keys(SECTION_TO_CONTROL_TAB).length).toBeGreaterThanOrEqual(15);

    // Required mount anchors for sibling Phase 1 tracks
    for (const anchorId of [
      "daily-rituals-root",
      "anpack-importer-root",
      "memory-forget-quick-root",
      "tailscale-mesh-wizard-root",
      "safety-grants-undo-root",
      "turn-xray-root",
      "audio-calibration-root",
      "doctor-status-root",
    ]) {
      expect(SETTINGS_HTML, `Missing mount anchor #${anchorId}`).toContain(`id="${anchorId}"`);
    }

    // Critical preserved invariants
    expect(SETTINGS_HTML).toMatch(/<section id="sec-plugins" class="panel">/);
    expect(SETTINGS_HTML).toMatch(/linux[- ]only/i);
    expect(SETTINGS_HTML).toContain('id="custom-hf-preview" class="banner banner-column"');
    expect(SETTINGS_HTML).toContain("Chat, voice &amp; tools (on ask) · watchers off");
  });

  it("starts in backwards-compatible all-sections mode and switches cleanly across all 6 tabs", async () => {
    const settings = await open();
    expect(settings.missingIds).toEqual([]);
    expect(settings.strayErrors).toEqual([]);
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("all");

    // Non-advanced sections are all immediately visible in default overview mode
    expect(settings.isShown("sec-character")).toBe(true);
    expect(settings.isShown("sec-mind")).toBe(true);
    expect(settings.isShown("sec-memory")).toBe(true);
    expect(settings.isShown("sec-devices")).toBe(true);
    expect(settings.isShown("sec-plugins")).toBe(true);

    // Developer / X-Ray tab & panel are collapsed behind Advanced toggle by default
    expect(settings.isShown("cc-tab-developer")).toBe(false);
    expect(settings.isShown("sec-developer")).toBe(false);

    // Click Brain & Performance tab -> isolates brain panels only
    settings.click("cc-tab-brain");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("brain");
    expect(settings.byId("cc-tab-brain").getAttribute("aria-selected")).toBe("true");
    expect(settings.isShown("sec-mind")).toBe(true);
    expect(settings.isShown("sec-helper-models")).toBe(true);
    expect(settings.isShown("sec-character")).toBe(false);
    expect(settings.isShown("sec-memory")).toBe(false);
    expect(settings.isShown("sec-devices")).toBe(false);
    expect(settings.isShown("sec-plugins")).toBe(false);

    // Click Memory & Files tab -> isolates memory panel & exposes #memory-forget-quick-root
    settings.click("cc-tab-memory");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("memory");
    expect(settings.isShown("sec-memory")).toBe(true);
    expect(settings.byId("memory-forget-quick-root").closest("#sec-memory")).not.toBeNull();
    expect(settings.isShown("sec-mind")).toBe(false);

    // Click Devices & Sync tab -> isolates devices & exposes #tailscale-mesh-wizard-root
    settings.click("cc-tab-devices");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("devices");
    expect(settings.isShown("sec-devices")).toBe(true);
    expect(settings.byId("tailscale-mesh-wizard-root").closest("#sec-devices")).not.toBeNull();
    expect(settings.isShown("sec-memory")).toBe(false);

    // Click Safety & Permissions tab -> isolates safety, MCP, and plugins
    settings.click("cc-tab-safety");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("safety");
    expect(settings.isShown("sec-safety-overview")).toBe(true);
    expect(settings.isShown("sec-mcp")).toBe(true);
    expect(settings.isShown("sec-plugins")).toBe(true);
    expect(settings.isShown("sec-devices")).toBe(false);

    // Click Companion tab -> isolates companion panels & exposes daily-rituals + anpack anchors
    settings.click("cc-tab-companion");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("companion");
    expect(settings.isShown("sec-character")).toBe(true);
    expect(settings.isShown("sec-voice")).toBe(true);
    expect(settings.isShown("sec-watch")).toBe(true);
    expect(settings.byId("anpack-importer-root").closest("#sec-character")).not.toBeNull();
    expect(settings.byId("daily-rituals-root").closest("#sec-watch")).not.toBeNull();
    expect(settings.isShown("sec-plugins")).toBe(false);

    // Clicking All Sections restores full overview
    settings.click("cc-tab-all");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("all");
    expect(settings.isShown("sec-character")).toBe(true);
    expect(settings.isShown("sec-mind")).toBe(true);
    expect(settings.isShown("sec-plugins")).toBe(true);
  });

  it("gates Developer / X-Ray tab behind Advanced toggle and gracefully falls back when turned off", async () => {
    const settings = await open();
    expect(settings.isShown("cc-tab-developer")).toBe(false);
    expect(settings.isShown("sec-developer")).toBe(false);

    settings.setChecked("advancedSettings", true);
    await settings.settle();

    expect(settings.isShown("cc-tab-developer")).toBe(true);
    settings.click("cc-tab-developer");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("developer");
    expect(settings.isShown("sec-developer")).toBe(true);
    expect(settings.isShown("sec-listeners")).toBe(true);
    expect(settings.isShown("sec-character")).toBe(false);
    expect(settings.byId("turn-xray-root").closest("#sec-developer")).not.toBeNull();
    expect(settings.byId("audio-calibration-root").closest("#sec-developer")).not.toBeNull();
    expect(settings.byId("doctor-status-root").closest("#sec-developer")).not.toBeNull();

    // Turning Advanced OFF while on Developer falls back safely so user is never on a blank page
    settings.setChecked("advancedSettings", false);
    await settings.settle();
    expect(settings.isShown("cc-tab-developer")).toBe(false);
    expect(settings.isShown("sec-developer")).toBe(false);
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("companion");
    expect(settings.isShown("sec-character")).toBe(true);
  });

  it("reveals matching sections across ALL tabs during #settings-search and restores active tab on clear", async () => {
    const settings = await open();
    // Focus on Companion tab first (Brain, Memory, Developer are hidden)
    settings.click("cc-tab-companion");
    expect(settings.isShown("sec-character")).toBe(true);
    expect(settings.isShown("sec-mind")).toBe(false);
    expect(settings.isShown("sec-search")).toBe(false);
    expect(settings.isShown("sec-developer")).toBe(false);

    const search = settings.input("settings-search");
    // Search for an Advanced setting in another tab ("brave" -> #sec-search in Memory tab)
    search.value = "brave";
    settings.fire(search, "input");
    expect(settings.isShown("braveApiKey")).toBe(true);
    expect(settings.isShown("sec-search")).toBe(true);
    expect(settings.isShown("sec-character")).toBe(false);

    // Search for a Developer/X-Ray setting while Advanced is still OFF ("astra doctor")
    search.value = "astra doctor";
    settings.fire(search, "input");
    expect(settings.isShown("sec-developer")).toBe(true);
    expect(settings.isShown("sec-search")).toBe(false);

    // Clearing search via Escape restores the focused Companion tab cleanly
    settings.press(search, "Escape");
    expect(search.value).toBe("");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("companion");
    expect(settings.isShown("sec-character")).toBe(true);
    expect(settings.isShown("sec-developer")).toBe(false);
    expect(settings.isShown("sec-mind")).toBe(false);
  });

  it("supports ARIA keyboard navigation on the tablist and cross-tab quick-jump actions", async () => {
    const settings = await open();
    const tabAll = settings.byId("cc-tab-all");
    settings.press(tabAll, "ArrowDown");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("companion");

    const tabCompanion = settings.byId("cc-tab-companion");
    settings.press(tabCompanion, "End");
    // Advanced is off, so End stops at safety (skipping hidden developer tab)
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("safety");

    const tabSafety = settings.byId("cc-tab-safety");
    settings.press(tabSafety, "Home");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("all");

    // Quick-jump from Devices tab to Encrypted LAN Sync switches cleanly to Memory tab
    settings.click("cc-tab-devices");
    expect(settings.isShown("sec-memory")).toBe(false);
    settings.click("cc-jump-lan-sync");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("memory");
    expect(settings.isShown("sec-memory")).toBe(true);

    // Quick-jump from Developer tab to Traces opens traces-block in Brain tab
    settings.setChecked("advancedSettings", true);
    await settings.settle();
    settings.click("cc-tab-developer");
    settings.click("cc-jump-traces");
    expect(settings.document.body.getAttribute("data-control-tab")).toBe("brain");
    expect(settings.isShown("sec-mind")).toBe(true);
    expect((settings.byId("traces-block") as unknown as { open: boolean }).open).toBe(true);
  });
});
