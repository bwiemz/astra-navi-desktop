import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { forwardSelfRepair } from "../src/main/settingsIpc.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import type { SettingsView } from "../src/shared/settings.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aichan-selfrepair-settings-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the self-repair settings", () => {
  it("default to on, with ten tries", async () => {
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    expect(config.value.selfRepair).toEqual({ enabled: true, maxAttempts: 10 });
  });

  it("accept three to twenty tries and refuse anything else", () => {
    for (const maxAttempts of [3, 10, 20]) {
      expect(SettingsPatchSchema.safeParse({ selfRepair: { maxAttempts } }).success).toBe(true);
    }
    for (const maxAttempts of [2, 25, 4.5, "5"]) {
      expect(SettingsPatchSchema.safeParse({ selfRepair: { maxAttempts } }).success).toBe(false);
    }
    expect(SettingsPatchSchema.safeParse({ selfRepair: { enabled: false } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ selfRepair: { enabled: "no" } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ selfRepair: { other: 1 } }).success).toBe(false);
  });
});

describe("the self-repair controls on the settings page", () => {
  let page: SettingsPage | null = null;
  afterEach(async () => {
    const closing = page;
    page = null;
    await closing?.close();
  });

  it("are carried by the settings view the main process sends, not filled in by the page", async () => {
    page = await openSettingsPage({
      seed: async ({ config }) => {
        await config.update({ selfRepair: { enabled: false, maxAttempts: 7 } });
      },
    });
    const bridge = (page.window as unknown as { aichanSettings: { load(): Promise<SettingsView> } })
      .aichanSettings;
    const view = await bridge.load();
    expect(view.selfRepair).toEqual({ enabled: false, maxAttempts: 7 });
    expect(page.input("selfRepair").checked).toBe(false);
    expect(page.input("selfRepair-maxAttempts").value).toBe("7");
  });

  it("show the saved values under the right words", async () => {
    page = await openSettingsPage();
    expect(page.section("sec-self-repair").text()).toContain("Self-repair");
    expect(page.text("sec-self-repair")).toContain("Repair her own parts when they break");
    expect(page.text("sec-self-repair")).toContain("Tries before she tells you");
    expect(page.input("selfRepair").checked).toBe(true);
    expect(page.input("selfRepair-maxAttempts").value).toBe("10");
    expect(page.input("selfRepair-maxAttempts").min).toBe("3");
    expect(page.input("selfRepair-maxAttempts").max).toBe("20");
  });

  it("write a patch when the switch is flipped and the tries are changed", async () => {
    page = await openSettingsPage();
    page.setChecked("selfRepair", false);
    await page.settle();
    expect(page.config.value.selfRepair).toEqual({ enabled: false, maxAttempts: 10 });

    page.fill("selfRepair-maxAttempts", "6");
    await page.settle();
    expect(page.config.value.selfRepair).toEqual({ enabled: false, maxAttempts: 6 });
    expect(page.input("selfRepair-maxAttempts").value).toBe("6");
  });

  it("refuse a number out of range and say so, leaving the saved value", async () => {
    page = await openSettingsPage();
    page.fill("selfRepair-maxAttempts", "25");
    await page.settle();
    expect(page.config.value.selfRepair.maxAttempts).toBe(10);
    expect(page.stamp().failed).toBe(true);
  });
});

describe("the self-repair settings, attached to a background daemon (I3)", () => {
  let page: SettingsPage | null = null;
  let background: AstraDaemon | null = null;
  afterEach(async () => {
    const closing = page;
    page = null;
    await closing?.close();
    const stopping = background;
    background = null;
    await stopping?.stop();
  });

  it(
    "reach the daemon's own settings when switched off or given fewer tries",
    async () => {
      // The daemon the app attached to: its own process, its own settings store.
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        workspaceDirOverride: dir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      await daemon.start();
      background = daemon;
      const calls: string[] = [];
      const client = {
        call: (method: string, params?: Record<string, unknown>) => {
          calls.push(method);
          return daemon.invokeRpc(method, params);
        },
      };
      page = await openSettingsPage({
        deps: ({ config }) => ({ onSelfRepairChanged: () => forwardSelfRepair(client, config) }),
      });
      expect(daemon.getConfigStore().value.selfRepair).toEqual({ enabled: true, maxAttempts: 10 });

      page.setChecked("selfRepair", false);
      await page.settle();
      expect(daemon.getConfigStore().value.selfRepair).toEqual({ enabled: false, maxAttempts: 10 });

      page.fill("selfRepair-maxAttempts", "4");
      await page.settle();
      expect(daemon.getConfigStore().value.selfRepair).toEqual({ enabled: false, maxAttempts: 4 });
      expect(calls).toEqual(["config.patch", "config.patch"]);

      // Embedded, the daemon reads the app's own store: nothing is sent.
      await forwardSelfRepair(null, page.config);
      expect(calls).toHaveLength(2);
    },
    testLimit(30_000),
  );
});
